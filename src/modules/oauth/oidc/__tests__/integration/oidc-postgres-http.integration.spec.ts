import { Pool } from 'pg';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { UnauthorizedException } from '@nestjs/common';
import { OidcAccessStatusService } from '../../token/oidc-access-status.service';
import { JwtService } from '@nestjs/jwt';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import * as schema from '@/_db/drizzle/schema';
import { OidcProviderStorageRepository } from '../../provider/oidc-provider-storage.repository';
import { revokeOidcAccount } from '../../provider/oidc-postgres.adapter';
import { OidcClientRegistry } from '../../client/oidc-client.registry';
import { OIDC_ROUTE_PATHS } from '../../provider/oidc-routes.constants';
import {
  AUTHENTICATED_TEST_USER,
  buildAuthorizeQuery,
  resolveAuthorizeRedirect,
  POST_LOGOUT_URI,
  completeRpInitiatedLogout,
  closeOidcTestServer,
  createAuthenticatedSessionBridge,
  createOidcTestServer,
  createPkcePair,
  createTestAppEnv,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  obtainAuthorizationCode,
  seedByteForgeWebClient,
  TEST_OIDC_RESOURCE,
} from '../fixtures/oidc-authorize.test-utils';

const enabled = process.env.OIDC_POSTGRES_CONCURRENCY_TEST === '1';

(enabled ? describe : describe.skip)('PostgreSQL OIDC HTTP lifecycle', () => {
  type ServerFixture = Awaited<ReturnType<typeof createOidcTestServer>>;
  let pools: Pool[] = [];
  let stores: OidcProviderStorageRepository[] = [];
  let servers: ServerFixture[] = [];

  beforeAll(async () => {
    if (process.env.CI !== 'true' || process.env.NODE_ENV !== 'test') {
      throw new Error('Use only the disposable CI PostgreSQL service');
    }
    pools = Array.from({ length: 2 }, () => new Pool({
      host: '127.0.0.1', port: 5432, user: 'oidc_ci',
      password: 'oidc_ci', database: 'oidc_ci', max: 2,
      connectionTimeoutMillis: 3000,
    }));
    await pools[0].query(`
      CREATE TABLE IF NOT EXISTS oidc_provider_storage (
        storage_key text PRIMARY KEY,
        payload jsonb NOT NULL,
        expires_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    stores = pools.map((pool) => new OidcProviderStorageRepository(
      new DrizzleService(drizzle(pool, { schema })),
    ));
  });

  beforeEach(async () => {
    await pools[0].query('TRUNCATE oidc_provider_storage');
    servers = [];
    for (const storageRepository of stores) {
      const registry = new OidcClientRegistry({} as never);
      seedByteForgeWebClient(registry);
      servers.push(await createOidcTestServer({
        registry,
        sessionBridge: createAuthenticatedSessionBridge(),
        appEnv: createTestAppEnv({ OIDC_STORAGE_BACKEND: 'postgres' }),
        storageRepository,
      }));
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(servers.map(({ server }) => closeOidcTestServer(server)));
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
  });

  async function authorize(server = servers[0]) {
    const { verifier, challenge } = createPkcePair();
    const code = await obtainAuthorizationCode(server.agent, challenge);
    const response = await exchangeAuthorizationCode(server.agent, code, verifier).expect(200);
    const token = response.body.refresh_token as string;
    expect(token).toBeTruthy();
    const row = await stores[0].get('RefreshToken:' + token) as { grantId: string };
    expect(row.grantId).toBeTruthy();
    return { token, grantId: row.grantId, idToken: response.body.id_token as string, accessToken: response.body.access_token as string };
  }

  async function assertRetired(grantId: string) {
    expect(await stores[0].get('revokedGrant:' + grantId)).toBe(true);
    expect(await stores[1].findGrantKeys(grantId, ['RefreshToken', 'AccessToken', 'AuthorizationCode'])).toEqual([]);
  }

  it('rejects signed access JWTs after grant revocation and account logout', async () => {
    const first = await authorize();
    const jwks = createLocalJWKSet((await servers[0].agent.get(OIDC_ROUTE_PATHS.jwks).expect(200)).body);
    const verifier = {
      verifyAccessToken: (token: string) => jwtVerify(token, jwks, {
        issuer: servers[0].appEnv.OIDC_ISSUER,
        audience: TEST_OIDC_RESOURCE,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      }),
    };
    const status = new OidcAccessStatusService(
      verifier as never, stores[1],
      { findAccount: jest.fn().mockResolvedValue({ accountId: AUTHENTICATED_TEST_USER.user.id }) } as never,
      servers[0].appEnv,
    );
    await expect(status.assertActive(first.accessToken)).resolves.toBeUndefined();
    await expect(stores[1].isAccessGrantActive('foreign-user', first.grantId, 0)).resolves.toBe(false);
    await servers[0].agent.post(OIDC_ROUTE_PATHS.revocation).type('form').send({
      client_id: 'byte-forge-web', token: first.token, token_type_hint: 'refresh_token',
    }).expect(200);
    await expect(status.assertActive(first.accessToken)).rejects.toBeInstanceOf(UnauthorizedException);
    const second = await authorize();
    await expect(status.assertActive(second.accessToken)).resolves.toBeUndefined();
    await revokeOidcAccount(stores[1], AUTHENTICATED_TEST_USER.user.id);
    // Offline verification still accepts the unexpired signature; online state does not.
    await expect(verifier.verifyAccessToken(second.accessToken)).resolves.toBeDefined();
    await expect(status.assertActive(second.accessToken)).rejects.toBeInstanceOf(UnauthorizedException);
    const fresh = await authorize();
    await expect(status.assertActive(fresh.accessToken)).resolves.toBeUndefined();
  }, 30000);

  it('rotates across instances, revokes replayed family and permits fresh authorization', async () => {
    const initial = await authorize();
    const rotated = await exchangeRefreshToken(servers[1].agent, initial.token).expect(200);
    const next = rotated.body.refresh_token as string;
    expect(next).not.toBe(initial.token);
    await exchangeRefreshToken(servers[0].agent, initial.token).expect(400);
    await assertRetired(initial.grantId);
    const refused = await exchangeRefreshToken(servers[1].agent, next).expect(400);
    expect(refused.body.error).toBe('invalid_grant');
    const fresh = await authorize();
    expect(fresh.grantId).not.toBe(initial.grantId);
    await exchangeRefreshToken(servers[1].agent, fresh.token).expect(200);
  }, 30000);

  it('revokes the family when both HTTP requests read the same unused token', async () => {
    const initial = await authorize();
    const key = 'RefreshToken:' + initial.token;
    let arrivals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(release, 5000);
    for (const store of stores) {
      const get = store.get.bind(store);
      let seen = false;
      jest.spyOn(store, 'get').mockImplementation(async (storageKey, tx) => {
        const value = await get(storageKey, tx);
        if (!tx && storageKey === key && !seen) {
          seen = true;
          expect(value).toBeDefined();
          expect(value).not.toHaveProperty('consumed');
          if (++arrivals === 2) release();
          await gate;
        }
        return value;
      });
    }
    try {
      const responses = await Promise.all(servers.map(({ agent }) =>
        exchangeRefreshToken(agent, initial.token).timeout({ deadline: 15000 }),
      ));
      expect(arrivals).toBe(2);
      expect(responses.filter((response) => response.status === 200).length).toBeLessThanOrEqual(1);
      expect(responses.some((response) => response.status === 400 && response.body.error === 'invalid_grant')).toBe(true);
      await assertRetired(initial.grantId);
      for (const response of responses) {
        if (response.status === 200) {
          await exchangeRefreshToken(servers[0].agent, response.body.refresh_token).expect(400);
        }
      }
    } finally {
      clearTimeout(timer);
      release();
    }
  }, 30000);

  it('retires existing OAuth grant families on verified all-device logout across instances', async () => {
    const registry = new OidcClientRegistry({} as never);
    seedByteForgeWebClient(registry);
    const appEnv = createTestAppEnv({ OIDC_STORAGE_BACKEND: 'postgres' });
    const logoutAllActiveSessions = jest.fn().mockResolvedValue(undefined);
    const logoutServer = await createOidcTestServer({
      registry,
      sessionBridge: createAuthenticatedSessionBridge(),
      appEnv,
      storageRepository: stores[0],
      endSession: {
        hostedAccessToken: new JwtService({}).sign({
          sub: AUTHENTICATED_TEST_USER.user.id,
          sessionId: AUTHENTICATED_TEST_USER.session.id,
          role: 'user',
        }, { secret: appEnv.JWT_USER_ACCESS_SECRET, expiresIn: 60 }),
        userAuthService: { logoutAllActiveSessions, logout: jest.fn() },
        cookieService: { clearUserTokens: jest.fn() } as never,
      },
    });
    servers.push(logoutServer);
    const current = await authorize(logoutServer);
    const other = await authorize(servers[1]);
    expect(current.grantId).not.toBe(other.grantId);

    await completeRpInitiatedLogout(logoutServer.agent, {
      id_token_hint: current.idToken,
      post_logout_redirect_uri: POST_LOGOUT_URI,
      state: 'all.cross-instance',
    }, 'all');

    expect(logoutAllActiveSessions).toHaveBeenCalledWith(AUTHENTICATED_TEST_USER.user.id, expect.any(String), expect.any(Object));
    await assertRetired(other.grantId);
    await exchangeRefreshToken(servers[1].agent, other.token).expect(400);
    await exchangeRefreshToken(servers[0].agent, current.token).expect(400);
  }, 30000);

  it('rejects a login interaction that was in flight when its account logged out', async () => {
    const registry = new OidcClientRegistry({} as never);
    seedByteForgeWebClient(registry);
    let entered!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sessionBridge = {
      resolveAuthenticatedUser: jest.fn(async () => {
        entered();
        await gate;
        return AUTHENTICATED_TEST_USER;
      }),
    };
    const server = await createOidcTestServer({
      registry,
      sessionBridge: sessionBridge as never,
      appEnv: createTestAppEnv({ OIDC_STORAGE_BACKEND: 'postgres' }),
      storageRepository: stores[0],
    });
    servers.push(server);
    const { challenge } = createPkcePair();
    const start = await server.agent.get(OIDC_ROUTE_PATHS.authorization)
      .query(buildAuthorizeQuery(challenge)).redirects(0).expect(303);
    const pending = server.agent.get(resolveAuthorizeRedirect(start.headers.location))
      .redirects(0).timeout({ deadline: 10000 }).then((response) => response);
    const timeout = setTimeout(release, 7000);
    try {
      await Promise.race([
        arrived,
        pending.then(() => { throw new Error('Login request completed before reaching the gate'); }),
      ]);
      await revokeOidcAccount(stores[1], AUTHENTICATED_TEST_USER.user.id);
      release();
      const response = await pending;
      expect(response.status).toBe(303);
      expect(response.headers.location).toContain('/oauth/error');
      const fresh = await authorize(servers[1]);
      await exchangeRefreshToken(servers[0].agent, fresh.token).expect(200);
    } finally {
      clearTimeout(timeout);
      release();
      await pending.catch(() => undefined);
    }
  }, 30000);

  it('rejects refresh racing with explicit HTTP revocation and preserves another grant', async () => {
    const initial = await authorize();
    const other = await authorize(servers[1]);
    expect(other.grantId).not.toBe(initial.grantId);
    const [refresh, revoked] = await Promise.all([
      exchangeRefreshToken(servers[0].agent, initial.token).timeout({ deadline: 15000 }),
      servers[1].agent.post(OIDC_ROUTE_PATHS.revocation).type('form').send({
        client_id: 'byte-forge-web',
        token: initial.token,
        token_type_hint: 'refresh_token',
      }).timeout({ deadline: 15000 }),
    ]);
    expect(revoked.status).toBe(200);
    await assertRetired(initial.grantId);
    await exchangeRefreshToken(servers[1].agent, initial.token).expect(400);
    if (refresh.status === 200) {
      await exchangeRefreshToken(servers[1].agent, refresh.body.refresh_token).expect(400);
    }
    await exchangeRefreshToken(servers[0].agent, other.token).expect(200);
  }, 30000);
});
