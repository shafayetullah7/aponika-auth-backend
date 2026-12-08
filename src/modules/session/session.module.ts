import { OidcStorageModule } from '@/modules/oauth/oidc/provider/oidc-storage.module';
import { AccountRevocationService } from './account-revocation.service';
import { Module } from '@nestjs/common';
import { AdminSessionRepository } from './admin-session.repository';
import { AdminSessionService } from './admin-session.service';
import { UserSessionRepository } from './user-session.repository';
import { UserSessionService } from './user-session.service';

@Module({
  imports: [OidcStorageModule],
  providers: [
    AdminSessionRepository,
    AdminSessionService,
    UserSessionRepository,
    UserSessionService,
    AccountRevocationService,
  ],
  exports: [
    AccountRevocationService,
    AdminSessionRepository,
    AdminSessionService,
    UserSessionRepository,
    UserSessionService,
  ],
})
export class SessionModule {}
