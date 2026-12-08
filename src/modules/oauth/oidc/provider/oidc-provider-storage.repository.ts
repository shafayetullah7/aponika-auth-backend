import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DrizzleTx } from '@/_db/drizzle/types';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import { oidcProviderStorageTable } from '@/_db/drizzle/schema/oauth';
import {
  deserializeOidcStorageValue,
  serializeOidcStorageValue,
} from './oidc-provider-storage.serialization';

export const AUTHORIZATION_GENERATION_KEY = 'authorizationGeneration';

export function accountGenerationKey(accountId: string): string {
  return `accountGeneration:${accountId}`;
}

export function readGeneration(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid OIDC authorization generation');
  }
  return value;
}

const authorizationGeneration = new AsyncLocalStorage<number>();

export function currentAuthorizationGeneration(): number | undefined {
  return authorizationGeneration.getStore();
}

type StorageEntry = {
  value: unknown;
  expiresAt: Date | null;
};

export type OidcStorageMutation = Pick<
  OidcProviderStorageRepository,
  'get' | 'set' | 'delete' | 'consume' | 'findGrantKeys' | 'findAccountModels' | 'findClientModels'
>;

@Injectable()
export class OidcProviderStorageRepository {
  constructor(private readonly drizzleService: DrizzleService) {}

  async withAuthorizationFence<T>(operation: () => Promise<T>): Promise<T> {
    if (currentAuthorizationGeneration() !== undefined) return operation();
    const generation = readGeneration(await this.get(AUTHORIZATION_GENERATION_KEY));
    return authorizationGeneration.run(generation, operation);
  }

  // A shared transaction-scoped lock coordinates all adapter mutations,
  // including membership moves and secondary indexes across model types.
  async withMutation<T>(
    operation: (store: OidcStorageMutation, tx: DrizzleTx) => Promise<T>,
  ): Promise<T> {
    return this.drizzleService.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(729640183119202602::bigint)`);
      return operation({
        get: (key) => this.get(key, tx),
        set: (key, value, ttl) => this.set(key, value, ttl, tx),
        delete: (key) => this.delete(key, tx),
        consume: (key, time) => this.consume(key, time, tx),
        findGrantKeys: (id, models) => this.findGrantKeys(id, models, tx),
        findAccountModels: (id) => this.findAccountModels(id, tx),
        findClientModels: (id) => this.findClientModels(id, tx),
      }, tx);
    });
  }

  async findClientModels(clientId: string, tx?: DrizzleTx) {
    return this.drizzleService.getExecutor(tx)
      .select({ storageKey: oidcProviderStorageTable.storageKey, payload: oidcProviderStorageTable.payload })
      .from(oidcProviderStorageTable)
      .where(sql`(
        ${oidcProviderStorageTable.payload}->>'clientId' = ${clientId}
        OR (split_part(${oidcProviderStorageTable.storageKey}, ':', 1) = 'Interaction'
          AND ${oidcProviderStorageTable.payload}#>>'{params,client_id}' = ${clientId})
      )`);
  }

  async findAccountModels(accountId: string, tx?: DrizzleTx) {
    return this.drizzleService.getExecutor(tx)
      .select({ storageKey: oidcProviderStorageTable.storageKey, payload: oidcProviderStorageTable.payload })
      .from(oidcProviderStorageTable)
      .where(sql`(
        ${oidcProviderStorageTable.payload}->>'accountId' = ${accountId}
        OR (split_part(${oidcProviderStorageTable.storageKey}, ':', 1) = 'Interaction'
          AND (${oidcProviderStorageTable.payload}#>>'{session,accountId}' = ${accountId}
            OR ${oidcProviderStorageTable.payload}#>>'{result,login,accountId}' = ${accountId}
            OR ${oidcProviderStorageTable.payload}#>>'{lastSubmission,login,accountId}' = ${accountId}))
      )`);
  }

  // A single PostgreSQL statement observes one committed snapshot without
  // contending on the global adapter mutation lock for every API request.
  async isAccessGrantActive(accountId: string, grantId: string, generation: number): Promise<boolean> {
    const generationKey = accountGenerationKey(accountId);
    const revokedKey = 'revokedGrant:' + grantId;
    const grantKey = 'Grant:' + grantId;
    const rows = await this.drizzleService.client
      .select({ storageKey: oidcProviderStorageTable.storageKey, payload: oidcProviderStorageTable.payload })
      .from(oidcProviderStorageTable)
      .where(and(
        inArray(oidcProviderStorageTable.storageKey, [generationKey, revokedKey, grantKey]),
        sql`(${oidcProviderStorageTable.expiresAt} IS NULL OR ${oidcProviderStorageTable.expiresAt} > statement_timestamp())`,
      ));
    const values = new Map(rows.map((row) => [row.storageKey, row.payload]));
    if (generation < readGeneration(values.get(generationKey)) || values.has(revokedKey)) return false;
    const grant = values.get(grantKey);
    return Boolean(grant && typeof grant === 'object' && Reflect.get(grant, 'accountId') === accountId);
  }

  async findGrantKeys(
    grantId: string,
    models: readonly string[],
    tx?: DrizzleTx,
  ): Promise<string[]> {
    const rows = await this.drizzleService.getExecutor(tx)
      .select({ storageKey: oidcProviderStorageTable.storageKey })
      .from(oidcProviderStorageTable)
      .where(and(
        sql`${oidcProviderStorageTable.payload}->>'grantId' = ${grantId}`,
        sql`split_part(${oidcProviderStorageTable.storageKey}, ':', 1) IN (${sql.join(models.map((model) => sql`${model}`), sql`, `)})`,
      ));
    return rows.map((row) => row.storageKey);
  }

  async get(storageKey: string, tx?: DrizzleTx): Promise<unknown | undefined> {
    const entry = await this.getEntry(storageKey, tx);
    return entry?.value;
  }

  async set(
    storageKey: string,
    value: unknown,
    maxAgeMs?: number,
    tx?: DrizzleTx,
  ): Promise<void> {
    const expiresAt =
      typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs)
        ? new Date(Date.now() + maxAgeMs)
        : null;

    await this.drizzleService.getExecutor(tx)
      .insert(oidcProviderStorageTable)
      .values({
        storageKey,
        payload: serializeOidcStorageValue(value),
        expiresAt,
      })
      .onConflictDoUpdate({
        target: oidcProviderStorageTable.storageKey,
        set: {
          payload: serializeOidcStorageValue(value),
          expiresAt,
        },
      });
  }

  async delete(storageKey: string, tx?: DrizzleTx): Promise<void> {
    await this.drizzleService.getExecutor(tx)
      .delete(oidcProviderStorageTable)
      .where(eq(oidcProviderStorageTable.storageKey, storageKey));
  }

  // PostgreSQL rechecks the WHERE predicate after a competing row update.
  // The winning consumer preserves the original TTL and all other claims.
  async consume(storageKey: string, consumedAt: number, tx?: DrizzleTx): Promise<boolean> {
    const [row] = await this.drizzleService.getExecutor(tx)
      .update(oidcProviderStorageTable)
      .set({
        payload: sql`jsonb_set(${oidcProviderStorageTable.payload}, '{consumed}', to_jsonb(${consumedAt}::bigint), true)`,
      })
      .where(
        and(
          eq(oidcProviderStorageTable.storageKey, storageKey),
          sql`(${oidcProviderStorageTable.expiresAt} IS NULL OR ${oidcProviderStorageTable.expiresAt} > clock_timestamp())`,
          sql`jsonb_typeof(${oidcProviderStorageTable.payload}) = 'object'`,
          sql`NOT (${oidcProviderStorageTable.payload} ? 'consumed')`,
        ),
      )
      .returning({ storageKey: oidcProviderStorageTable.storageKey });

    return row !== undefined;
  }

  private async getEntry(
    storageKey: string,
    tx?: DrizzleTx,
  ): Promise<StorageEntry | undefined> {
    const [row] = await this.drizzleService.getExecutor(tx)
      .select()
      .from(oidcProviderStorageTable)
      .where(eq(oidcProviderStorageTable.storageKey, storageKey))
      .limit(1);

    if (!row) {
      return undefined;
    }

    if (
      row.expiresAt && row.expiresAt.getTime() <= Date.now()
    ) {
      // Do not delete a newer replacement written after the initial read.
      await this.drizzleService.getExecutor(tx)
        .delete(oidcProviderStorageTable)
        .where(
          and(
            eq(oidcProviderStorageTable.storageKey, storageKey),
            sql`${oidcProviderStorageTable.expiresAt} <= clock_timestamp()`,
          ),
        );
      return undefined;
    }

    return {
      value: deserializeOidcStorageValue(row.payload),
      expiresAt: row.expiresAt,
    };
  }
}
