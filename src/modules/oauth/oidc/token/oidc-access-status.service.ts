import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { AppEnvService } from '@/libs/config/app-env.service';
import { OidcJwksClientService } from '@/libs/auth/oidc-jwks-client.service';
import { OidcAccountService } from '../login/oidc-account.service';
import { accountGenerationKey, OidcProviderStorageRepository, readGeneration } from '../provider/oidc-provider-storage.repository';

@Injectable()
export class OidcAccessStatusService {
  constructor(
    private readonly verifier: OidcJwksClientService,
    private readonly storage: OidcProviderStorageRepository,
    private readonly accounts: OidcAccountService,
    private readonly env: AppEnvService,
  ) {}

  async assertActive(token: string): Promise<void> {
    const backend = this.env.OIDC_STORAGE_BACKEND ?? (this.env.NODE_ENV === 'test' ? 'memory' : 'postgres');
    if (backend !== 'postgres') throw new ServiceUnavailableException('Access token status unavailable');
    try {
      const { payload } = await this.verifier.verifyAccessToken(token);
      const { sub, aponika_grant_id: grantId, aponika_generation: generation } = payload;
      if (typeof sub !== 'string' || !sub || typeof grantId !== 'string' || !grantId ||
          typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
        throw new UnauthorizedException('Invalid access token status claims');
      }
      const account = await this.accounts.findAccount(undefined, sub);
      if (!account) throw new UnauthorizedException('Account unavailable');
      const active = await this.storage.withMutation(async (store) => {
        const current = readGeneration(await store.get(accountGenerationKey(sub)));
        if (generation < current || await store.get('revokedGrant:' + grantId)) return false;
        const grant = await store.get('Grant:' + grantId);
        return Boolean(grant && typeof grant === 'object' && Reflect.get(grant, 'accountId') === sub);
      });
      if (!active) throw new UnauthorizedException('Access token revoked');
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('Access token status unavailable');
    }
  }
}
