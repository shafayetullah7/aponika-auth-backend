import { HttpStatus } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { UserStatusEnum } from '@/_db/drizzle/enum';
import { AuditActionEnum } from '@/_db/drizzle/enum/audit-action.enum';
import { AuditActorTypeEnum } from '@/_db/drizzle/enum/audit-actor-type.enum';
import { DrizzleService } from '@/_db/drizzle/drizzle.service';
import { ErrorCode } from '@/libs/response/error.schema';
import { hashEmailVerificationToken } from '@/libs/verification/email-verification-token';
import { AuditService } from '@/modules/audit/audit.service';
import { EmailVerificationRepository } from '@/modules/identity/email-verification.repository';
import { IdentityRepository } from '@/modules/identity/identity.repository';
import { MailService } from '@/libs/mail/mail.service';
import { UserSessionService } from '@/modules/session/user-session.service';
import { UserLoginRateLimiterService } from '../../user-login-rate-limiter.service';
import { UserAuthService } from '../../user-auth.service';

jest.mock('@/modules/session/hosted-account-lock', () => ({ lockHostedAccount: jest.fn() }));

jest.mock('@/libs/crypto/password', () => ({
  hashPassword: jest.fn(async (value: string) => `hashed:${value}`),
  verifyPassword: jest.fn(async (plain: string, hash: string) =>
    hash === `hashed:${plain}`,
  ),
}));

jest.mock('@/libs/verification/email-verification-token', () => ({
  generateEmailVerificationToken: jest.fn(() => 'plain-verification-token'),
  hashEmailVerificationToken: jest.fn((token: string) => `hash:${token}`),
}));

describe('UserAuthService', () => {
  const identityRepository = {
    findByEmail: jest.fn(),
    findByEmailWithCredentialAndProfile: jest.fn(),
    findByIdWithCredentialAndProfile: jest.fn(),
    createUserWithCredential: jest.fn(),
    findCredentialByUserId: jest.fn(),
    markEmailVerified: jest.fn(),
  };

  const emailVerificationRepository = {
    create: jest.fn(),
    findActiveByTokenHash: jest.fn(),
    markConsumed: jest.fn(),
    consumeActiveForUser: jest.fn(),
  };

  const userSessionService = {
    createSession: jest.fn(),
    setRefreshTokenHash: jest.fn(),
    rotateRefreshToken: jest.fn(),
    getSessionWithUser: jest.fn(),
    isSessionActive: jest.fn(),
    revokeSession: jest.fn(),
    revokeSessionForUser: jest.fn(),
    revokeAllActiveByUserId: jest.fn(),
  };

  const userLoginRateLimiter = {
    assertCanAttempt: jest.fn(),
    recordFailedAttempt: jest.fn(),
    reset: jest.fn(),
  };
  const userRegistrationRateLimiter = {
    assertCanAttempt: jest.fn(),
    recordAttempt: jest.fn(),
  };
  const userVerificationResendRateLimiter = {
    assertCanRequest: jest.fn(),
    assertCanSend: jest.fn(),
    recordRequest: jest.fn(),
    recordSent: jest.fn(),
  };

  const auditService = {
    record: jest.fn(),
  };

  const mailService = {
    sendEmailVerification: jest.fn(),
  };

  const drizzleService = {
    transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback('tx'),
    ),
  };

  const jwtService = {
    signAsync: jest.fn(async () => 'signed-token'),
    verifyAsync: jest.fn(),
  };

  const appEnv = {
    JWT_USER_ACCESS_SECRET: 'user-access-secret',
    JWT_USER_REFRESH_SECRET: 'user-refresh-secret',
    JWT_USER_ACCESS_EXP: '15m',
    JWT_USER_REFRESH_EXP: '7d',
  };

  const i18n = {
    t: jest.fn((key: string) => key),
  };

  let service: UserAuthService;

  const user = {
    id: 'user-1',
    email: 'user@example.com',
    status: UserStatusEnum.ACTIVE,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const credential = {
    userId: user.id,
    passwordHash: 'hashed:Password1!',
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const profile = {
    userId: user.id,
    displayName: 'Jane Doe',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const session = {
    id: 'session-1',
    userId: user.id,
    deviceInfo: {},
    ip: '127.0.0.1',
    refreshTokenHash: 'hashed:placeholder',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new UserAuthService(
      identityRepository as unknown as IdentityRepository,
      emailVerificationRepository as unknown as EmailVerificationRepository,
      userSessionService as unknown as UserSessionService,
      userLoginRateLimiter as unknown as UserLoginRateLimiterService,
      userRegistrationRateLimiter as unknown as import('../../user-registration-rate-limiter.service').UserRegistrationRateLimiterService,
      userVerificationResendRateLimiter as unknown as import('../../user-verification-resend-rate-limiter.service').UserVerificationResendRateLimiterService,
      auditService as unknown as AuditService,
      mailService as unknown as MailService,
      drizzleService as unknown as DrizzleService,
      jwtService as unknown as import('@nestjs/jwt').JwtService,
      appEnv as never,
      i18n as unknown as I18nService,
    );
  });

  it('registers a user, stores verification token, audits, and sends email', async () => {
    identityRepository.findByEmail.mockResolvedValue(null);
    identityRepository.createUserWithCredential.mockResolvedValue({
      user,
      credential,
      profile,
    });
    emailVerificationRepository.create.mockResolvedValue({
      id: 'verification-1',
    });

    const result = await service.register(
      {
        email: user.email,
        password: 'Password1!',
        name: profile.displayName,
      },
      'en',
      '127.0.0.1',
    );

    expect(result).toEqual({
      id: user.id,
      email: user.email,
      displayName: profile.displayName,
      emailVerified: false,
      status: user.status,
    });
    expect(emailVerificationRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        tokenHash: 'hash:plain-verification-token',
      }),
      'tx',
    );
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: AuditActorTypeEnum.USER,
        actorId: user.id,
        action: AuditActionEnum.USER_REGISTERED,
        resourceType: 'user',
        resourceId: user.id,
        ip: '127.0.0.1',
      }),
      'tx',
    );
    expect(mailService.sendEmailVerification).toHaveBeenCalledWith({
      to: user.email,
      token: 'plain-verification-token',
      displayName: profile.displayName,
    });
  });

  it('throws 409 when email already exists', async () => {
    identityRepository.findByEmail.mockResolvedValue(user);

    await expect(
      service.register(
        {
          email: user.email,
          password: 'Password1!',
          name: 'Jane Doe',
        },
        'en',
      ),
    ).rejects.toMatchObject({
      statusCode: HttpStatus.CONFLICT,
      errorCode: ErrorCode.DUPLICATE_ENTRY,
    });

    expect(identityRepository.createUserWithCredential).not.toHaveBeenCalled();
  });

  it('verifies email and marks credential verified', async () => {
    const verification = {
      id: 'verification-1',
      userId: user.id,
      tokenHash: hashEmailVerificationToken('plain-verification-token'),
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      createdAt: new Date(),
    };

    emailVerificationRepository.findActiveByTokenHash.mockResolvedValue(
      verification,
    );
    identityRepository.findCredentialByUserId.mockResolvedValue(credential);

    const result = await service.verifyEmail(
      { token: 'plain-verification-token' },
      'en',
    );

    expect(result).toEqual({ emailVerified: true });
    expect(identityRepository.markEmailVerified).toHaveBeenCalledWith(
      user.id,
      'tx',
    );
    expect(emailVerificationRepository.markConsumed).toHaveBeenCalledWith(
      verification.id,
      'tx',
    );
  });

  it('rejects invalid verification tokens', async () => {
    emailVerificationRepository.findActiveByTokenHash.mockResolvedValue(null);

    await expect(
      service.verifyEmail({ token: 'bad-token' }, 'en'),
    ).rejects.toMatchObject({
      statusCode: HttpStatus.BAD_REQUEST,
      errorCode: ErrorCode.INVALID_EMAIL_VERIFICATION_TOKEN,
    });
  });

  it('treats repeat verification as idempotent success', async () => {
    const verification = {
      id: 'verification-1',
      userId: user.id,
      tokenHash: 'hash:plain-verification-token',
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      createdAt: new Date(),
    };

    emailVerificationRepository.findActiveByTokenHash.mockResolvedValue(
      verification,
    );
    identityRepository.findCredentialByUserId.mockResolvedValue({
      ...credential,
      emailVerified: true,
    });

    const result = await service.verifyEmail(
      { token: 'plain-verification-token' },
      'en',
    );

    expect(result).toEqual({ emailVerified: true });
    expect(identityRepository.markEmailVerified).not.toHaveBeenCalled();
    expect(emailVerificationRepository.markConsumed).toHaveBeenCalledWith(
      verification.id,
      'tx',
    );
  });

  it('logs in verified users and audits success', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue({
      user,
      credential: { ...credential, emailVerified: true },
      profile,
    });
    identityRepository.findByIdWithCredentialAndProfile.mockResolvedValue({ user, credential: { ...credential, emailVerified: true }, profile });
    userSessionService.createSession.mockResolvedValue(session);

    const result = await service.login(
      { email: user.email, password: 'Password1!' },
      { userAgent: 'jest' },
      '127.0.0.1',
      'en',
    );

    expect(result.user.emailVerified).toBe(true);
    expect(userSessionService.setRefreshTokenHash).toHaveBeenCalledWith(session.id, 'signed-token', 'tx');
    expect(userSessionService.createSession).toHaveBeenCalledWith(expect.objectContaining({ userId: user.id }), 'tx');
    expect(userLoginRateLimiter.reset).toHaveBeenCalled();
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditActionEnum.USER_LOGIN_SUCCESS,
        actorId: user.id,
      }),
      'tx',
    );
  });

  it.each(['password', 'status', 'verification'])('rejects login when %s changes after password verification', async (change) => {
    const initial = { user, credential: { ...credential, emailVerified: true }, profile };
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue(initial);
    identityRepository.findByIdWithCredentialAndProfile.mockResolvedValue({
      ...initial,
      user: { ...user, status: change === 'status' ? UserStatusEnum.SUSPENDED : UserStatusEnum.ACTIVE },
      credential: { ...initial.credential, passwordHash: change === 'password' ? 'new-hash' : credential.passwordHash, emailVerified: change !== 'verification' },
    });
    await expect(service.login({ email: user.email, password: 'Password1!' }, {}, '127.0.0.1')).rejects.toMatchObject({
      statusCode: HttpStatus.UNAUTHORIZED,
    });
    expect(userSessionService.createSession).not.toHaveBeenCalled();
    expect(jwtService.signAsync).not.toHaveBeenCalled();
  });

  it('rejects login for unverified email', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue({
      user,
      credential,
      profile,
    });

    await expect(
      service.login(
        { email: user.email, password: 'Password1!' },
        {},
        '127.0.0.1',
        'en',
      ),
    ).rejects.toMatchObject({
      statusCode: HttpStatus.UNAUTHORIZED,
      errorCode: ErrorCode.INVALID_CREDENTIALS,
    });

    expect(userSessionService.createSession).not.toHaveBeenCalled();
    expect(userLoginRateLimiter.recordFailedAttempt).toHaveBeenCalled();
  });

  it('resends verification email for unverified users', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue({
      user,
      credential,
      profile,
    });
    emailVerificationRepository.create.mockResolvedValue({
      id: 'verification-2',
    });

    await service.resendVerificationEmail(
      { email: user.email },
      'en',
      '127.0.0.1',
    );

    expect(emailVerificationRepository.consumeActiveForUser).toHaveBeenCalledWith(
      user.id,
      'tx',
    );
    expect(emailVerificationRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        tokenHash: 'hash:plain-verification-token',
      }),
      'tx',
    );
    expect(mailService.sendEmailVerification).toHaveBeenCalledWith({
      to: user.email,
      token: 'plain-verification-token',
      displayName: profile.displayName,
    });
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditActionEnum.USER_VERIFICATION_RESENT,
        actorId: user.id,
      }),
      'tx',
    );
    expect(userVerificationResendRateLimiter.recordSent).toHaveBeenCalledWith(
      user.email,
    );
  });

  it('no-ops resend for unknown email', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue(
      null,
    );

    await service.resendVerificationEmail(
      { email: 'missing@example.com' },
      'en',
      '127.0.0.1',
    );

    expect(emailVerificationRepository.consumeActiveForUser).not.toHaveBeenCalled();
    expect(mailService.sendEmailVerification).not.toHaveBeenCalled();
    expect(userVerificationResendRateLimiter.recordSent).not.toHaveBeenCalled();
  });

  it('no-ops resend for already verified users', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue({
      user,
      credential: { ...credential, emailVerified: true },
      profile,
    });

    await service.resendVerificationEmail(
      { email: user.email },
      'en',
      '127.0.0.1',
    );

    expect(emailVerificationRepository.consumeActiveForUser).not.toHaveBeenCalled();
    expect(mailService.sendEmailVerification).not.toHaveBeenCalled();
    expect(userVerificationResendRateLimiter.recordSent).not.toHaveBeenCalled();
  });

  it('throws when resend is rate limited', async () => {
    userVerificationResendRateLimiter.assertCanRequest.mockImplementation(() => {
      throw {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        errorCode: ErrorCode.TOO_MANY_REQUESTS,
      };
    });

    await expect(
      service.resendVerificationEmail(
        { email: user.email },
        'en',
        '127.0.0.1',
      ),
    ).rejects.toMatchObject({
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      errorCode: ErrorCode.TOO_MANY_REQUESTS,
    });
  });

  it('rejects login with wrong password', async () => {
    identityRepository.findByEmailWithCredentialAndProfile.mockResolvedValue({
      user,
      credential: { ...credential, emailVerified: true },
      profile,
    });

    await expect(
      service.login(
        { email: user.email, password: 'WrongPass1!' },
        {},
        '127.0.0.1',
        'en',
      ),
    ).rejects.toMatchObject({
      statusCode: HttpStatus.UNAUTHORIZED,
      errorCode: ErrorCode.INVALID_CREDENTIALS,
    });
  });

  it('revokes the session and audits logout', async () => {
    userSessionService.revokeSessionForUser.mockResolvedValueOnce(session);
    await service.logout(session.id, user.id, '127.0.0.1');

    expect(userSessionService.revokeSessionForUser).toHaveBeenCalledWith(session.id, user.id, 'tx');
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: AuditActorTypeEnum.USER,
        actorId: user.id,
        action: AuditActionEnum.USER_LOGOUT,
        resourceType: 'user_session',
        resourceId: session.id,
        ip: '127.0.0.1',
      }),
      'tx',
    );
  });

  it('does not audit a foreign or absent session as revoked', async () => {
    userSessionService.revokeSessionForUser.mockResolvedValueOnce(null);
    await service.logout(session.id, user.id, '127.0.0.1');
    expect(userSessionService.revokeSessionForUser).toHaveBeenCalledWith(session.id, user.id, 'tx');
    expect(auditService.record).not.toHaveBeenCalled();
  });

  it('revokes all active sessions and audits bulk logout', async () => {
    userSessionService.revokeAllActiveByUserId = jest.fn().mockResolvedValue(2);

    await service.logoutAllActiveSessions(user.id, '127.0.0.1');

    expect(userSessionService.revokeAllActiveByUserId).toHaveBeenCalledWith(
      user.id,
      'tx',
    );
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: AuditActorTypeEnum.USER,
        actorId: user.id,
        action: AuditActionEnum.USER_LOGOUT,
        resourceType: 'user_session',
        resourceId: user.id,
        metadata: { revokedSessions: 2 },
        ip: '127.0.0.1',
      }),
      'tx',
    );
  });

  it('skips audit when no active sessions remain', async () => {
    userSessionService.revokeAllActiveByUserId = jest.fn().mockResolvedValue(0);
    auditService.record.mockClear();

    await service.logoutAllActiveSessions(user.id, '127.0.0.1');

    expect(auditService.record).not.toHaveBeenCalled();
  });

  it('uses the caller transaction for account-wide revocation and audit', async () => {
    userSessionService.revokeAllActiveByUserId.mockResolvedValueOnce(1);
    const tx = {} as never;
    await service.logoutAllActiveSessions(user.id, null, tx);
    expect(drizzleService.transaction).not.toHaveBeenCalled();
    expect(userSessionService.revokeAllActiveByUserId).toHaveBeenCalledWith(user.id, tx);
    expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { revokedSessions: 1 },
    }), tx);
  });

  it('rejects a refresh whose session changed after credential verification', async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: user.id, sessionId: session.id, role: 'user' });
    userSessionService.getSessionWithUser.mockResolvedValue({
      session: { ...session, refreshTokenHash: 'hashed:refresh-token' },
      user, credential: { ...credential, emailVerified: true }, profile,
    });
    userSessionService.isSessionActive.mockReturnValue(true);
    userSessionService.rotateRefreshToken.mockResolvedValueOnce(null);
    await expect(service.refreshTokens('refresh-token')).rejects.toThrow('Session changed during refresh');
    expect(userSessionService.rotateRefreshToken).toHaveBeenCalledWith(
      session.id, user.id, 'hashed:refresh-token', 'signed-token',
    );
    expect(userSessionService.setRefreshTokenHash).not.toHaveBeenCalled();
  });

  it('rejects a refresh with a foreign subject before rotation', async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: 'other-user', sessionId: session.id, role: 'user' });
    userSessionService.getSessionWithUser.mockResolvedValue({
      session, user, credential: { ...credential, emailVerified: true }, profile,
    });
    await expect(service.refreshTokens('refresh-token')).rejects.toThrow('Invalid session');
    expect(userSessionService.rotateRefreshToken).not.toHaveBeenCalled();
  });

  it('rejects refresh when session is revoked', async () => {
    jwtService.verifyAsync.mockResolvedValue({
      sub: user.id,
      sessionId: session.id,
      role: 'user',
    });
    userSessionService.getSessionWithUser.mockResolvedValue({
      session: { ...session, revokedAt: new Date() },
      user,
      credential: { ...credential, emailVerified: true },
      profile,
    });
    userSessionService.isSessionActive.mockReturnValue(false);

    await expect(service.refreshTokens('refresh-token')).rejects.toMatchObject({
      message: 'Session revoked or expired',
    });
  });
  it('reports refresh database outages as unavailable', async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: user.id, role: 'user', sessionId: session.id });
    userSessionService.getSessionWithUser.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.refreshTokens('refresh-token')).rejects.toMatchObject({ status: 503 });
  });
});
