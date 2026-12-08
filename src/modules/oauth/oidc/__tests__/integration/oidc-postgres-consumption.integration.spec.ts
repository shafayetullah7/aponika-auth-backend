import { PasswordResetAttemptRepository } from '@/modules/password-reset/password-reset-attempt.repository';
import { AdminSessionRepository } from '@/modules/session/admin-session.repository';
import { UserSessionRepository } from '@/modules/session/user-session.repository';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import * as schema from '@/_db/drizzle/schema';
import { oidcProviderStorageTable } from '@/_db/drizzle/schema/oauth';
import { OidcProviderStorageRepository } from '../../provider/oidc-provider-storage.repository';
import { OidcPostgresAdapter, revokeOidcAccount, withdrawOidcConsent, setOidcClientAvailability } from '../../provider/oidc-postgres.adapter';

const enabled = process.env.OIDC_POSTGRES_CONCURRENCY_TEST === '1';

(enabled ? describe : describe.skip)('PostgreSQL token consumption', () => {
  let firstPool: Pool;
  let secondPool: Pool;
  let first: OidcProviderStorageRepository;
  let second: OidcProviderStorageRepository;
  let firstDb: ReturnType<typeof drizzle<typeof schema>>;

  beforeAll(async () => {
    if (process.env.CI !== 'true' || process.env.NODE_ENV !== 'test') {
      throw new Error('Use only the disposable CI PostgreSQL service');
    }
    const config = {
      host: '127.0.0.1',
      port: 5432,
      user: 'oidc_ci',
      password: 'oidc_ci',
      database: 'oidc_ci',
      max: 1,
    };
    firstPool = new Pool(config);
    secondPool = new Pool(config);
    firstDb = drizzle(firstPool, { schema });
    first = new OidcProviderStorageRepository(new DrizzleService(firstDb));
    second = new OidcProviderStorageRepository(
      new DrizzleService(drizzle(secondPool, { schema })),
    );
    await firstPool.query(`
      CREATE TABLE oidc_provider_storage (
        storage_key text PRIMARY KEY,
        payload jsonb NOT NULL,
        expires_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await firstPool.query(`
      CREATE TABLE user_sessions (
        id uuid PRIMARY KEY, user_id uuid NOT NULL,
        device_info jsonb NOT NULL DEFAULT '{}', ip inet,
        refresh_token_hash varchar(255) NOT NULL,
        revoked_at timestamptz, expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  });

  beforeAll(async () => {
    await firstPool.query(`
      CREATE TABLE admin_sessions (
        id uuid PRIMARY KEY, admin_id uuid NOT NULL,
        device_info jsonb NOT NULL DEFAULT '{}', ip inet,
        refresh_token_hash varchar(255) NOT NULL,
        revoked_at timestamptz, expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await firstPool.query(`
      CREATE TABLE password_reset_attempts (
        id uuid PRIMARY KEY, email varchar(255) NOT NULL UNIQUE,
        otp_hash varchar(255) NOT NULL, expires_at timestamptz NOT NULL,
        consumed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  });

  afterAll(async () => {
    await Promise.all([firstPool?.end(), secondPool?.end()]);
  });

  it.each(['RefreshToken', 'AuthorizationCode'])(
    'only one independent connection can consume %s',
    async (model) => {
      const id = randomUUID();
      const key = model + ':' + id;
      const payload = { grantId: randomUUID(), clientId: 'test-client' };
      await first.set(key, payload, 60_000);
      const [before] = await firstDb
        .select()
        .from(oidcProviderStorageTable)
        .where(eq(oidcProviderStorageTable.storageKey, key));
      const outcomes = await Promise.allSettled([
        first.consume(key, Math.floor(Date.now() / 1000)),
        second.consume(key, Math.floor(Date.now() / 1000)),
      ]);
      expect(outcomes).toEqual(expect.arrayContaining([
        { status: 'fulfilled', value: true },
        { status: 'fulfilled', value: false },
      ]));
      const [after] = await firstDb
        .select()
        .from(oidcProviderStorageTable)
        .where(eq(oidcProviderStorageTable.storageKey, key));
      expect(after.expiresAt).toEqual(before.expiresAt);
      expect(after.payload).toMatchObject({
        ...payload,
        consumed: expect.any(Number),
      });
      await expect(second.consume(key, 1)).resolves.toBe(false);
      expect(await first.get(key)).toEqual(after.payload);
    },
  );

  it('preserves simultaneous membership, recovers orphan rows and refuses late writes', async () => {
    const grantId = randomUUID();
    const refresh = new OidcPostgresAdapter('RefreshToken', first);
    const access = new OidcPostgresAdapter('AccessToken', second);
    const grant = new OidcPostgresAdapter('Grant', first);
    await grant.upsert(grantId, { accountId: 'test-account' }, 3600);
    const ids = Array.from({ length: 8 }, () => randomUUID());
    await Promise.all(ids.map((id, index) =>
      (index % 2 === 0 ? refresh : access).upsert(id, { grantId }, 3600),
    ));
    const members = await first.get('grant:' + grantId);
    expect(members).toBeInstanceOf(Map);
    expect((members as Map<string, number>).size).toBe(ids.length);
    const orphan = randomUUID();
    await first.set('RefreshToken:' + orphan, { grantId }, 60_000);
    const racing = randomUUID();
    await Promise.allSettled([
      access.upsert(racing, { grantId }, 3600),
      refresh.revokeByGrantId(grantId),
    ]);
    for (const [index, id] of ids.entries()) {
      expect(await (index % 2 === 0 ? refresh : access).find(id)).toBeUndefined();
    }
    expect(await first.get('RefreshToken:' + orphan)).toBeUndefined();
    expect(await second.get('AccessToken:' + racing)).toBeUndefined();
    await expect(access.upsert(randomUUID(), { grantId }, 3600)).rejects.toThrow('revoked');
    await expect(grant.upsert(grantId, { accountId: 'test-account' }, 3600)).rejects.toThrow('revoked');
    expect(await grant.find(grantId)).toBeUndefined();
    const unaffected = randomUUID();
    await access.upsert(unaffected, { grantId: randomUUID() }, 3600);
    expect(await access.find(unaffected)).toBeDefined();
  });

  it('keeps the revocation marker for an empty grant and preserves consumed state', async () => {
    const refresh = new OidcPostgresAdapter('RefreshToken', first);
    const grantId = randomUUID();
    await refresh.revokeByGrantId(grantId);
    await expect(refresh.upsert(randomUUID(), { grantId }, 3600)).rejects.toThrow('revoked');
    const id = randomUUID();
    const payload = { grantId: randomUUID() };
    await refresh.upsert(id, payload, 3600);
    await refresh.consume(id);
    await new OidcPostgresAdapter('RefreshToken', second).upsert(id, payload, 3600);
    await expect(refresh.consume(id)).rejects.toThrow('invalid_grant');
    expect(await refresh.find(id)).toBeUndefined();
    expect(await first.get('revokedGrant:' + payload.grantId)).toBe(true);
  });

  it('allows one hosted hash rotation and refuses writes after revocation', async () => {
    const owner = randomUUID();
    const id = randomUUID();
    await firstPool.query(
      "INSERT INTO user_sessions(id, user_id, refresh_token_hash, expires_at) VALUES ($1, $2, 'original', now() + interval '1 hour')",
      [id, owner],
    );
    const firstSessions = new UserSessionRepository(new DrizzleService(firstDb));
    const secondSessions = new UserSessionRepository(new DrizzleService(drizzle(secondPool, { schema })));
    expect(await firstSessions.rotateRefreshHash(id, randomUUID(), 'original', 'foreign')).toBeNull();
    const results = await Promise.all([
      firstSessions.rotateRefreshHash(id, owner, 'original', 'first'),
      secondSessions.rotateRefreshHash(id, owner, 'original', 'second'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results.find(Boolean)!;
    await expect(secondSessions.revokeForUser(id, owner)).resolves.not.toBeNull();
    expect(await firstSessions.rotateRefreshHash(id, owner, winner.refreshTokenHash, 'late')).toBeNull();
    const stored = await secondSessions.findById(id);
    expect(stored?.revokedAt).not.toBeNull();
    expect(stored?.refreshTokenHash).toBe(winner.refreshTokenHash);
  });

  it('allows one admin hash rotation across connections and rejects expired or revoked sessions', async () => {
    const owner = randomUUID();
    const id = randomUUID();
    await firstPool.query(
      "INSERT INTO admin_sessions(id, admin_id, refresh_token_hash, expires_at) VALUES ($1, $2, 'original', now() + interval '1 hour')",
      [id, owner],
    );
    const a = new AdminSessionRepository(new DrizzleService(firstDb));
    const b = new AdminSessionRepository(new DrizzleService(drizzle(secondPool, { schema })));
    expect(await a.rotateRefreshHash(id, randomUUID(), 'original', 'foreign')).toBeNull();
    const results = await Promise.all([
      a.rotateRefreshHash(id, owner, 'original', 'first'),
      b.rotateRefreshHash(id, owner, 'original', 'second'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results.find(Boolean)!;
    await b.revoke(id);
    expect(await a.rotateRefreshHash(id, owner, winner.refreshTokenHash, 'late')).toBeNull();
    const expired = randomUUID();
    await firstPool.query(
      "INSERT INTO admin_sessions(id, admin_id, refresh_token_hash, expires_at) VALUES ($1, $2, 'original', now() - interval '1 second')",
      [expired, owner],
    );
    expect(await b.rotateRefreshHash(expired, owner, 'original', 'late')).toBeNull();
  });

  it('isolates browser logout and retires only the selected account across connections', async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const grant = new OidcPostgresAdapter('Grant', first);
    const token = new OidcPostgresAdapter('RefreshToken', second);
    const session = new OidcPostgresAdapter('Session', first);
    const browserA = randomUUID();
    const browserB = randomUUID();
    const foreignBrowser = randomUUID();
    const grantA = randomUUID();
    const grantB = randomUUID();
    const foreignGrant = randomUUID();
    for (const [id, accountId] of [[grantA, owner], [grantB, owner], [foreignGrant, other]]) {
      await grant.upsert(id, { accountId }, 3600);
      await token.upsert(id, { accountId, grantId: id }, 3600);
    }
    for (const [id, accountId] of [[browserA, owner], [browserB, owner], [foreignBrowser, other]]) {
      await session.upsert(id, { accountId, uid: id }, 3600);
    }
    await session.destroy(browserA);
    expect(await session.find(browserB)).toBeDefined();
    expect(await token.find(grantB)).toBeDefined();

    await revokeOidcAccount(second, owner);
    for (const id of [grantA, grantB]) {
      expect(await token.find(id)).toBeUndefined();
      expect(await grant.find(id)).toBeUndefined();
      await expect(token.upsert(randomUUID(), { grantId: id }, 3600)).rejects.toThrow('revoked');
    }
    expect(await session.findByUid(browserB)).toBeUndefined();
    await expect(session.upsert(browserB, { accountId: owner, uid: browserB }, 3600)).rejects.toThrow('revoked');
    expect(await session.find(foreignBrowser)).toBeDefined();
    expect(await token.find(foreignGrant)).toBeDefined();
    await revokeOidcAccount(first, owner);
    expect(await token.find(foreignGrant)).toBeDefined();
  });

  it('rolls back provider and hosted revocation together when completion fails', async () => {
    const owner = randomUUID();
    const hostedId = randomUUID();
    const grantId = randomUUID();
    const providerSessionId = randomUUID();
    const sessions = new UserSessionRepository(new DrizzleService(firstDb));
    const grant = new OidcPostgresAdapter('Grant', first);
    const token = new OidcPostgresAdapter('RefreshToken', second);
    const providerSession = new OidcPostgresAdapter('Session', first);
    await firstPool.query(
      "INSERT INTO user_sessions(id, user_id, refresh_token_hash, expires_at) VALUES ($1, $2, 'original', now() + interval '1 hour')",
      [hostedId, owner],
    );
    await grant.upsert(grantId, { accountId: owner }, 3600);
    await token.upsert(grantId, { accountId: owner, grantId }, 3600);
    await providerSession.upsert(providerSessionId, { accountId: owner, uid: providerSessionId }, 3600);

    await expect(revokeOidcAccount(first, owner, async (tx) => {
      expect(await sessions.revokeAllActiveByUserId(owner, tx)).toBe(1);
      throw new Error('audit failed');
    })).rejects.toThrow('audit failed');
    expect((await sessions.findById(hostedId))?.revokedAt).toBeNull();
    expect(await token.find(grantId)).toBeDefined();
    expect(await providerSession.find(providerSessionId)).toBeDefined();
    expect(await second.get('revokedGrant:' + grantId)).toBeUndefined();

    await revokeOidcAccount(second, owner, async (tx) => {
      expect(await sessions.revokeAllActiveByUserId(owner, tx)).toBe(1);
    });
    expect((await sessions.findById(hostedId))?.revokedAt).not.toBeNull();
    expect(await token.find(grantId)).toBeUndefined();
    expect(await providerSession.find(providerSessionId)).toBeUndefined();
  });

  it('rejects stale authorization of new IDs while permitting fresh and unrelated authorization', async () => {
    const owner = randomUUID();
    const foreign = randomUUID();
    const grant = new OidcPostgresAdapter('Grant', first);
    const interaction = new OidcPostgresAdapter('Interaction', first);
    const existing = randomUUID();
    const oldPayload = { session: { accountId: owner } };
    await interaction.upsert(existing, oldPayload, 3600);
    await first.withAuthorizationFence(async () => {
      await revokeOidcAccount(second, owner);
      await expect(grant.upsert(randomUUID(), { accountId: owner }, 3600)).rejects.toThrow('superseded');
      await expect(interaction.upsert(randomUUID(), { result: { login: { accountId: owner } } }, 3600)).rejects.toThrow('superseded');
      await expect(grant.upsert(randomUUID(), { accountId: foreign }, 3600)).resolves.toBeUndefined();
    });
    expect(await interaction.find(existing)).toBeUndefined();
    await expect(interaction.upsert(existing, oldPayload, 3600)).rejects.toThrow('revoked');
    const fresh = randomUUID();
    await first.withAuthorizationFence(() => grant.upsert(fresh, { accountId: owner }, 3600));
    expect(await grant.find(fresh)).toBeDefined();
  });

  it('retires only the selected account-client grants and fences stale consent writes', async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const clientId = randomUUID();
    const otherClient = randomUUID();
    const grant = new OidcPostgresAdapter('Grant', first);
    const refresh = new OidcPostgresAdapter('RefreshToken', second);
    const interaction = new OidcPostgresAdapter('Interaction', first);
    const session = new OidcPostgresAdapter('Session', first);
    const selected = randomUUID();
    const foreignAccount = randomUUID();
    const foreignClient = randomUUID();
    for (const [id, accountId, client] of [
      [selected, owner, clientId], [foreignAccount, other, clientId], [foreignClient, owner, otherClient],
    ]) {
      await grant.upsert(id, { accountId, clientId: client }, 3600);
      await refresh.upsert(id, { accountId, clientId: client, grantId: id }, 3600);
    }
    const pending = randomUUID();
    await interaction.upsert(pending, { session: { accountId: owner }, params: { client_id: clientId } }, 3600);
    await session.upsert(owner, { accountId: owner }, 3600);
    await first.withAuthorizationFence(async () => {
      await second.withMutation((store) => withdrawOidcConsent(store, owner, clientId));
      await expect(grant.upsert(randomUUID(), { accountId: owner, clientId }, 3600)).rejects.toThrow('consent withdrawal');
      await expect(grant.upsert(randomUUID(), { accountId: owner, clientId: otherClient }, 3600)).resolves.toBeUndefined();
    });
    expect(await refresh.find(selected)).toBeUndefined();
    expect(await grant.find(selected)).toBeUndefined();
    expect(await interaction.find(pending)).toBeUndefined();
    expect(await refresh.find(foreignAccount)).toBeDefined();
    expect(await refresh.find(foreignClient)).toBeDefined();
    expect(await session.find(owner)).toBeDefined();
    await first.withAuthorizationFence(() => grant.upsert(randomUUID(), { accountId: owner, clientId }, 3600));
  });

  it('disables a client across connections without restoring retired grants on enable', async () => {
    const owner = randomUUID();
    const clientId = randomUUID();
    const otherClient = randomUUID();
    const grant = new OidcPostgresAdapter('Grant', first);
    const refresh = new OidcPostgresAdapter('RefreshToken', second);
    const retired = randomUUID();
    const unaffected = randomUUID();
    await grant.upsert(retired, { accountId: owner, clientId }, 3600);
    await refresh.upsert(retired, { grantId: retired, accountId: owner, clientId }, 3600);
    await grant.upsert(unaffected, { accountId: owner, clientId: otherClient }, 3600);
    await first.withAuthorizationFence(async () => {
      await second.withMutation((store) => setOidcClientAvailability(store, clientId, true));
      await expect(grant.upsert(randomUUID(), { accountId: owner, clientId }, 3600)).rejects.toThrow('client disabled');
      await second.withMutation((store) => setOidcClientAvailability(store, clientId, false));
      await expect(grant.upsert(randomUUID(), { accountId: owner, clientId }, 3600)).rejects.toThrow('client status change');
    });
    expect(await refresh.find(retired)).toBeUndefined();
    expect(await grant.find(unaffected)).toBeDefined();
    await expect(grant.upsert(retired, { accountId: owner, clientId }, 3600)).rejects.toThrow('revoked');
    await first.withAuthorizationFence(() => grant.upsert(randomUUID(), { accountId: owner, clientId }, 3600));
  });

  it('consumes a password reset only once across independent transactions', async () => {
    const id = randomUUID();
    const email = id + '@example.test';
    await firstPool.query(
      "INSERT INTO password_reset_attempts(id, email, otp_hash, expires_at) VALUES ($1, $2, 'hash', now() + interval '1 hour')",
      [id, email],
    );
    const attempts = new PasswordResetAttemptRepository(new DrizzleService(firstDb));
    await expect(first.withMutation(async (_store, tx) => {
      expect(await attempts.consumeForReset(email, id, 'hash', tx)).toBe(true);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await attempts.findByEmail(email)).not.toBeNull();
    expect(await first.withMutation((_store, tx) => attempts.consumeForReset(email, id, 'wrong', tx))).toBe(false);
    const outcomes = await Promise.all([
      first.withMutation((_store, tx) => attempts.consumeForReset(email, id, 'hash', tx)),
      second.withMutation((_store, tx) => attempts.consumeForReset(email, id, 'hash', tx)),
    ]);
    expect(outcomes.sort()).toEqual([false, true]);
    expect(await attempts.findByEmail(email)).toBeNull();
  });

  it('rejects expired, absent and non-object records without creating rows', async () => {
    const expired = 'RefreshToken:' + randomUUID();
    const missing = 'RefreshToken:' + randomUUID();
    const malformed = 'RefreshToken:' + randomUUID();
    await first.set(expired, { grantId: 'test' }, -1000);
    await first.set(malformed, 'invalid', 60_000);
    await expect(second.consume(expired, 1)).resolves.toBe(false);
    await expect(second.consume(missing, 1)).resolves.toBe(false);
    await expect(second.consume(malformed, 1)).resolves.toBe(false);
    expect(await first.get(missing)).toBeUndefined();
    expect(await first.get(malformed)).toBe('invalid');
  });
});
