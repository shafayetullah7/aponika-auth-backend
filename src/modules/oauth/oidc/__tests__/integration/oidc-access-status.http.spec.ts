import { INestApplication, ServiceUnavailableException, UnauthorizedException, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppEnvService } from '@/libs/config/app-env.service';
import { OidcAccessStatusController } from '../../token/oidc-access-status.controller';
import { OidcAccessStatusService } from '../../token/oidc-access-status.service';
import { OidcStatusAdmissionService } from '../../token/oidc-status-admission.service';

describe('OIDC access status HTTP contract', () => {
  let app: INestApplication;
  const status = { assertActive: jest.fn() };
  const env = { OIDC_STATUS_MAX_REQUESTS_PER_MINUTE: 3, OIDC_STATUS_MAX_IN_FLIGHT: 1 };
  const path = '/api/v1/oauth/token/status';

  beforeEach(async () => {
    jest.resetAllMocks();
    status.assertActive.mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      controllers: [OidcAccessStatusController],
      providers: [
        OidcStatusAdmissionService,
        { provide: OidcAccessStatusService, useValue: status },
        { provide: AppEnvService, useValue: env },
      ],
    }).compile();
    app = module.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterEach(async () => { await app.close(); });

  it('returns an empty non-cacheable 204 for active bearer credentials', async () => {
    const response = await request(app.getHttpServer()).post(path)
      .set('Authorization', 'Bearer signed-token').expect(204).expect('Cache-Control', 'no-store');
    expect(response.text).toBe('');
    expect(status.assertActive).toHaveBeenCalledWith('signed-token');
  });

  it('rejects missing and malformed authorization without reaching verification', async () => {
    await request(app.getHttpServer()).post(path).expect(401).expect('Cache-Control', 'no-store');
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer two words').expect(401);
    expect(status.assertActive).not.toHaveBeenCalled();
  });

  it('returns 401 for revoked tokens and 503 for unavailable state', async () => {
    status.assertActive.mockRejectedValueOnce(new UnauthorizedException('Revoked'));
    status.assertActive.mockRejectedValueOnce(new ServiceUnavailableException('Unavailable'));
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(401).expect('Cache-Control', 'no-store');
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(503).expect('Cache-Control', 'no-store');
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(204);
  });

  it('limits aggregate requests even if forwarded addresses vary', async () => {
    for (let i = 0; i < 3; i++) {
      await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').set('X-Forwarded-For', '192.0.2.' + i).expect(204);
    }
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').set('X-Forwarded-For', '192.0.2.99').expect(429).expect('Cache-Control', 'no-store');
    expect(status.assertActive).toHaveBeenCalledTimes(3);
  });

  it('rejects overload without queueing and releases capacity on failure', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    status.assertActive.mockImplementationOnce(async () => {
      entered();
      await gate;
      throw new ServiceUnavailableException('Unavailable');
    });
    const first = request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(503).then((r) => r);
    try {
      await started;
      await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(503);
    } finally {
      release();
      await first;
    }
    await request(app.getHttpServer()).post(path).set('Authorization', 'Bearer token').expect(204);
    expect(status.assertActive).toHaveBeenCalledTimes(2);
  });
});
