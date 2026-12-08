import { Injectable } from '@nestjs/common';
import { currentAuthorizationGeneration } from '../provider/oidc-provider-storage.repository';
import { OidcAccountService } from '../login/oidc-account.service';

type OidcTokenLike = {
  kind?: string;
  accountId?: string;
  grantId?: string;
};

@Injectable()
export class OidcTokenClaimsService {
  constructor(private readonly accountService: OidcAccountService) {}

  extraTokenClaims = async (
    ctx: unknown,
    token: OidcTokenLike,
  ): Promise<Record<string, unknown> | undefined> => {
    if (token.kind !== 'AccessToken' || !token.accountId) {
      return undefined;
    }

    const account = await this.accountService.findAccount(ctx, token.accountId);
    if (!account || !token.grantId) {
      throw new Error('Cannot issue access token without an eligible account and grant');
    }

    const claims = await account.claims();
    return {
      aponika_grant_id: token.grantId,
      aponika_generation: currentAuthorizationGeneration() ?? 0,
      email: claims.email,
      email_verified: claims.email_verified,
    };
  };
}
