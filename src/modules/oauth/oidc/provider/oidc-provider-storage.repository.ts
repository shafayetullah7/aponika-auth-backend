import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import { oidcProviderStorageTable } from '@/_db/drizzle/schema/oauth';
import {
  deserializeOidcStorageValue,
  serializeOidcStorageValue,
} from './oidc-provider-storage.serialization';

type StorageEntry = {
  value: unknown;
  expiresAt: Date | null;
};

@Injectable()
export class OidcProviderStorageRepository {
  constructor(private readonly drizzleService: DrizzleService) {}

  async get(storageKey: string): Promise<unknown | undefined> {
    const entry = await this.getEntry(storageKey);
    return entry?.value;
  }

  async set(
    storageKey: string,
    value: unknown,
    maxAgeMs?: number,
  ): Promise<void> {
    const expiresAt =
      typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs)
        ? new Date(Date.now() + maxAgeMs)
        : null;

    await this.drizzleService.client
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

  async delete(storageKey: string): Promise<void> {
    await this.drizzleService.client
      .delete(oidcProviderStorageTable)
      .where(eq(oidcProviderStorageTable.storageKey, storageKey));
  }

  // PostgreSQL rechecks the WHERE predicate after a competing row update.
  // The winning consumer preserves the original TTL and all other claims.
  async consume(storageKey: string, consumedAt: number): Promise<boolean> {
    const [row] = await this.drizzleService.client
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
  ): Promise<StorageEntry | undefined> {
    const [row] = await this.drizzleService.client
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
      await this.drizzleService.client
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
