import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { OidcAccessStatusService } from '../../token/oidc-access-status.service';

describe('OidcAccessStatusService', () => {
  const claims = { sub: 'user-1', aponika_grant_id: 'grant-1', aponika_generation: 2 };
  const verifier = { verifyAccessToken: jest.fn() };
  const accounts = { findAccount: jest.fn() };
  const get = jest.fn();
  const storage = { withMutation: jest.fn(async (operation: (store: { get: typeof get }) => Promise<boolean>) => operation({ get })) };
  const service = new OidcAccessStatusService(verifier as never, storage as never, accounts as never, { OIDC_STORAGE_BACKEND: 'postgres' } as never);

  beforeEach(() => {
    jest.clearAllMocks();
    verifier.verifyAccessToken.mockResolvedValue({ payload: claims });
    accounts.findAccount.mockResolvedValue({ accountId: 'user-1' });
    get.mockImplementation(async (key: string) => key === 'Grant:grant-1' ? { accountId: 'user-1' } : undefined);
  });

  it('accepts a signed token for an eligible account with a live grant', async () => {
    await expect(service.assertActive('jwt')).resolves.toBeUndefined();
  });
  it('rejects a token issued before the account logout', async () => {
    get.mockResolvedValueOnce(3);
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects a retired grant', async () => {
    get.mockResolvedValueOnce(2).mockResolvedValueOnce(true);
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects foreign grants', async () => {
    get.mockResolvedValueOnce(2).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ accountId: 'another-user' });
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('rejects legacy tokens without signed status claims', async () => {
    verifier.verifyAccessToken.mockResolvedValueOnce({ payload: { sub: 'user-1' } });
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('fails closed when state is unavailable', async () => {
    get.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.assertActive('jwt')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
