import { Injectable } from '@nestjs/common';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import type { DrizzleTx } from '@/_db/drizzle/types';
import { AppEnvService } from '@/libs/config/app-env.service';
import { OidcProviderStorageRepository } from '@/modules/oauth/oidc/provider/oidc-provider-storage.repository';
import { revokeOidcAccount } from '@/modules/oauth/oidc/provider/oidc-postgres.adapter';
import { lockHostedAccount } from './hosted-account-lock';
import { UserSessionRepository } from './user-session.repository';

@Injectable()
export class AccountRevocationService {
  constructor(
    private readonly storage: OidcProviderStorageRepository,
    private readonly sessions: UserSessionRepository,
    private readonly drizzle: DrizzleService,
    private readonly env: AppEnvService,
  ) {}

  async revoke(userId: string, change: (tx: DrizzleTx) => Promise<void>): Promise<void> {
    const complete = async (tx: DrizzleTx) => {
      await lockHostedAccount(tx, userId);
      await change(tx);
      await this.sessions.revokeAllActiveByUserId(userId, tx);
    };
    const backend = this.env.OIDC_STORAGE_BACKEND ?? (this.env.NODE_ENV === 'test' ? 'memory' : 'postgres');
    if (backend === 'postgres') {
      await revokeOidcAccount(this.storage, userId, complete);
    } else if (this.env.NODE_ENV === 'test') {
      await this.drizzle.transaction(complete);
    } else {
      throw new Error('Account revocation requires PostgreSQL OIDC storage');
    }
  }
}
