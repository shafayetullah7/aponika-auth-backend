import { Module, forwardRef } from '@nestjs/common';
import { OidcStorageModule } from './oidc/provider/oidc-storage.module';
import { OidcModule } from './oidc/oidc.module';
import { OAuthClientRepository } from './repositories/oauth-client.repository';
import { OAuthClientService } from './oauth-client.service';
import { OAuthConsentRepository } from './repositories/oauth-consent.repository';

@Module({
  imports: [OidcStorageModule, forwardRef(() => OidcModule)],
  providers: [OAuthClientRepository, OAuthClientService, OAuthConsentRepository],
  exports: [
    OAuthClientRepository,
    OAuthClientService,
    OAuthConsentRepository,
    OidcModule,
  ],
})
export class OAuthModule {}
