import { Module } from '@nestjs/common';
import { OidcStorageModule } from './oidc/provider/oidc-storage.module';
import { OidcClientRegistry } from './oidc/client/oidc-client.registry';
import { OAuthClientRepository } from './repositories/oauth-client.repository';
import { OAuthClientService } from './oauth-client.service';
import { OAuthConsentRepository } from './repositories/oauth-consent.repository';

@Module({
  imports: [OidcStorageModule],
  providers: [OAuthClientRepository, OAuthClientService, OAuthConsentRepository, OidcClientRegistry],
  exports: [
    OAuthClientRepository,
    OAuthClientService,
    OAuthConsentRepository,
    OidcClientRegistry,
  ],
})
export class OAuthModule {}
