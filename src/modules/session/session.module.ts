import { OidcProviderStorageRepository } from '@/modules/oauth/oidc/provider/oidc-provider-storage.repository';
import { AccountRevocationService } from './account-revocation.service';
import { Module } from '@nestjs/common';
import { AdminSessionRepository } from './admin-session.repository';
import { AdminSessionService } from './admin-session.service';
import { UserSessionRepository } from './user-session.repository';
import { UserSessionService } from './user-session.service';

@Module({
  providers: [
    OidcProviderStorageRepository,
    AdminSessionRepository,
    AdminSessionService,
    UserSessionRepository,
    UserSessionService,
    AccountRevocationService,
  ],
  exports: [
    AdminSessionRepository,
    AdminSessionService,
    UserSessionRepository,
    UserSessionService,
  ],
})
export class SessionModule {}
