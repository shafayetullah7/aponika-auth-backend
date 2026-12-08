import { Module } from '@nestjs/common';
import { DrizzleModule } from '@/_db/drizzle/drizzle.module';
import { OidcProviderStorageRepository } from './oidc-provider-storage.repository';

@Module({
  imports: [DrizzleModule],
  providers: [OidcProviderStorageRepository],
  exports: [OidcProviderStorageRepository],
})
export class OidcStorageModule {}
