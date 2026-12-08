import { currentAuthorizationGeneration, OidcProviderStorageRepository } from '../oidc/provider/oidc-provider-storage.repository';
import { assertOidcScopeActive, withdrawOidcConsent } from '../oidc/provider/oidc-postgres.adapter';
import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import {
  oauthConsentsTable,
  oauthClientsTable,
  TOAuthConsent,
  TNewOAuthConsent,
} from '@/_db/drizzle/schema/oauth';
import { DrizzleTx } from '@/_db/drizzle/types';

@Injectable()
export class OAuthConsentRepository {
  constructor(
    private readonly drizzleService: DrizzleService,
    private readonly storage: OidcProviderStorageRepository,
  ) {}

  async findRemembered(
    userId: string,
    oauthClientId: string,
    tx?: DrizzleTx,
  ): Promise<TOAuthConsent | null> {
    const executor = this.drizzleService.getExecutor(tx);
    const [row] = await executor
      .select()
      .from(oauthConsentsTable)
      .where(
        and(
          eq(oauthConsentsTable.userId, userId),
          eq(oauthConsentsTable.oauthClientId, oauthClientId),
          eq(oauthConsentsTable.remember, true),
        ),
      )
      .limit(1);

    return row ?? null;
  }

  async listRememberedByUser(
    userId: string,
  ): Promise<
    Array<TOAuthConsent & { clientId: string; clientName: string }>
  > {
    const rows = await this.drizzleService.client
      .select({
        consent: oauthConsentsTable,
        clientId: oauthClientsTable.clientId,
        clientName: oauthClientsTable.name,
      })
      .from(oauthConsentsTable)
      .innerJoin(
        oauthClientsTable,
        eq(oauthConsentsTable.oauthClientId, oauthClientsTable.id),
      )
      .where(
        and(
          eq(oauthConsentsTable.userId, userId),
          eq(oauthConsentsTable.remember, true),
        ),
      );

    return rows.map((row) => ({
      ...row.consent,
      clientId: row.clientId,
      clientName: row.clientName,
    }));
  }

  async deleteRememberedByClientId(
    userId: string,
    clientId: string,
  ): Promise<boolean> {
    return this.storage.withMutation(async (store, tx) => {
    const [client] = await tx
      .select({ id: oauthClientsTable.id })
      .from(oauthClientsTable)
      .where(eq(oauthClientsTable.clientId, clientId))
      .limit(1);

    if (!client) {
      return false;
    }

    const deleted = await tx
      .delete(oauthConsentsTable)
      .where(
        and(
          eq(oauthConsentsTable.userId, userId),
          eq(oauthConsentsTable.oauthClientId, client.id),
        ),
      )
      .returning({ id: oauthConsentsTable.id });

    if (deleted.length === 0) return false;
    await withdrawOidcConsent(store, userId, clientId);
    return true;
    });
  }

  async upsert(
    data: Pick<TNewOAuthConsent, 'userId' | 'oauthClientId' | 'scopes' | 'remember'>,
    tx?: DrizzleTx,
  ): Promise<TOAuthConsent> {
    if (!tx && currentAuthorizationGeneration() !== undefined) {
      return this.storage.withMutation(async (store, innerTx) => {
        const [client] = await innerTx.select({ clientId: oauthClientsTable.clientId }).from(oauthClientsTable).where(eq(oauthClientsTable.id, data.oauthClientId)).limit(1);
        if (!client) throw new Error('OAuth client unavailable');
        await assertOidcScopeActive(store, [data.userId], [client.clientId]);
        return this.upsert(data, innerTx);
      });
    }
    const executor = this.drizzleService.getExecutor(tx);
    const [row] = await executor
      .insert(oauthConsentsTable)
      .values(data)
      .onConflictDoUpdate({
        target: [oauthConsentsTable.userId, oauthConsentsTable.oauthClientId],
        set: {
          scopes: data.scopes,
          remember: data.remember,
          updatedAt: new Date(),
        },
      })
      .returning();

    return row;
  }
}
