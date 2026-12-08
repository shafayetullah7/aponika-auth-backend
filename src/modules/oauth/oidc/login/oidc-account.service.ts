import { Injectable } from '@nestjs/common';
import { UserStatusEnum } from '@/_db/drizzle/enum';
import { IdentityRepository } from '@/modules/identity/identity.repository';

type OidcAccount = {
  accountId: string;
  claims: (
    use?: string,
    scope?: string,
    claims?: Record<string, unknown> | null,
    rejected?: string[],
  ) => Promise<Record<string, unknown>>;
};

@Injectable()
export class OidcAccountService {
  constructor(private readonly identityRepository: IdentityRepository) {}

  async findAccount(
    _ctx: unknown,
    id: string,
  ): Promise<OidcAccount | undefined> {
    const user = await this.identityRepository.findById(id);
    if (!user || user.status === UserStatusEnum.SUSPENDED) {
      return undefined;
    }

    const credential = await this.identityRepository.findCredentialByUserId(
      id,
    );
    if (!credential?.emailVerified) {
      return undefined;
    }

    return {
      accountId: id,
      claims: async () => ({
        sub: id,
        email: user.email,
        email_verified: credential.emailVerified,
      }),
    };
  }
}
