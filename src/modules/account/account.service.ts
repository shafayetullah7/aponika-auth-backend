import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditActionEnum } from '@/_db/drizzle/enum/audit-action.enum';
import { AuditActorTypeEnum } from '@/_db/drizzle/enum/audit-actor-type.enum';
import { UserStatusEnum } from '@/_db/drizzle/enum';
import { AuditService } from '@/modules/audit/audit.service';
import { PasswordResetAttemptRepository } from '@/modules/password-reset/password-reset-attempt.repository';
import { AccountRevocationService } from '@/modules/session/account-revocation.service';
import { isUserSessionActive, UserSessionRepository } from '@/modules/session/user-session.repository';
import { I18nService } from 'nestjs-i18n';
import {
  TUser,
  TUserCredential,
  TUserProfile,
} from '@/_db/drizzle/schema/identity';
import { hashPassword, verifyPassword } from '@/libs/crypto/password';
import { CustomException } from '@/libs/exceptions/custom.exception';
import { ErrorCode } from '@/libs/response/error.schema';
import { AuthenticatedUser } from '@/libs/types/authenticated-user.type';
import { IdentityRepository } from '@/modules/identity/identity.repository';
import { PublicUser } from '@/modules/user-auth/user-auth.service';
import { ChangePasswordInput } from './dto/change-password.dto';
import { UpdateProfileInput } from './dto/update-profile.dto';

@Injectable()
export class AccountService {
  constructor(
    private readonly identityRepository: IdentityRepository,
    private readonly i18n: I18nService,
    private readonly revocation: AccountRevocationService,
    private readonly sessions: UserSessionRepository,
    private readonly resetAttempts: PasswordResetAttemptRepository,
    private readonly audit: AuditService,
  ) {}

  async updateProfile(
    auth: AuthenticatedUser,
    payload: UpdateProfileInput,
    lang: string = 'en',
  ): Promise<PublicUser> {
    const profile = await this.identityRepository.upsertProfileDisplayName(
      auth.user.id,
      payload.name,
    );

    return this.toPublicUser(auth.user, auth.credential, profile);
  }

  async changePassword(
    auth: AuthenticatedUser,
    payload: ChangePasswordInput,
    lang: string = 'en',
  ): Promise<void> {
    const passwordMatches = await verifyPassword(
      payload.currentPassword,
      auth.credential.passwordHash,
    );

    if (!passwordMatches) {
      throw new CustomException({
        message: this.i18n.t('message.error.invalidCredentials', { lang }),
        statusCode: HttpStatus.UNAUTHORIZED,
        errorCode: ErrorCode.INVALID_CREDENTIALS,
      });
    }

    const passwordHash = await hashPassword(payload.newPassword);
    await this.revocation.revoke(auth.user.id, async (tx) => {
      const current = await this.identityRepository.findByIdWithCredentialAndProfile(auth.user.id, tx);
      const session = await this.sessions.findById(auth.session.id, tx);
      if (!current || current.user.status !== UserStatusEnum.ACTIVE ||
          !current.credential.emailVerified ||
          current.credential.passwordHash !== auth.credential.passwordHash ||
          !session || session.userId !== auth.user.id || !isUserSessionActive(session)) {
        throw new CustomException({
          message: this.i18n.t('message.error.invalidCredentials', { lang }),
          statusCode: HttpStatus.UNAUTHORIZED,
          errorCode: ErrorCode.INVALID_CREDENTIALS,
        });
      }
      await this.identityRepository.updatePasswordHash(auth.user.id, passwordHash, tx);
      await this.resetAttempts.deleteByEmail(current.user.email, tx);
      await this.audit.record({
        actorType: AuditActorTypeEnum.USER,
        actorId: auth.user.id,
        action: AuditActionEnum.USER_PASSWORD_CHANGED,
        resourceType: 'user',
        resourceId: auth.user.id,
      }, tx);
    });
  }

  private toPublicUser(
    user: TUser,
    credential: TUserCredential,
    profile: TUserProfile | null,
  ): PublicUser {
    return {
      id: user.id,
      email: user.email,
      displayName: profile?.displayName ?? null,
      emailVerified: credential.emailVerified,
      status: user.status,
    };
  }
}
