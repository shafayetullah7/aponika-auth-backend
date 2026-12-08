import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import * as schema from '@/_db/drizzle/schema';
import { oidcProviderStorageTable } from '@/_db/drizzle/schema/oauth';
import { OidcProviderStorageRepository } from '../../provider/oidc-provider-storage.repository';
import { OidcPostgresAdapter } from '../../provider/oidc-postgres.adapter';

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
        new OidcPostgresAdapter(model, first).consume(id),
        new OidcPostgresAdapter(model, second).consume(id),
      ]);
      expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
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
