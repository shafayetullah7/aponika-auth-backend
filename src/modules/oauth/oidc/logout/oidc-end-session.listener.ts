import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { AppEnvService } from '@/libs/config/app-env.service';
import { CookieService } from '@/libs/cookie/cookie.service';
import { UserAuthService } from '@/modules/user-auth/user-auth.service';
import { UserSessionService } from '@/modules/session/user-session.service';
import type { OidcProviderInstance } from '../provider/oidc-provider.factory';
import {
  isAllDevicesLogoutState,
  isOidcEndSessionSuccessContext,
  readEndSessionLogoutState,
  readOidcExpressPair,
} from '../provider/oidc-provider.types';

type HostedAccessPayload = {
  sub: string;
  sessionId: string;
  role: 'user';
  exp: number;
};

@Injectable()
export class OidcEndSessionListener {
  private readonly logger = new Logger(OidcEndSessionListener.name);

  constructor(
    private readonly userAuthService: UserAuthService,
    private readonly cookieService: CookieService,
    private readonly jwtService: JwtService,
    private readonly appEnv: AppEnvService,
    private readonly userSessionService: UserSessionService,
  ) {}

  attach(provider: OidcProviderInstance): void {
    provider.on('end_session.success', (ctx) => {
      this.handleEndSessionSuccess(ctx);
    });
  }

  private handleEndSessionSuccess(ctx: unknown): void {
    if (!isOidcEndSessionSuccessContext(ctx)) return;
    const pair = readOidcExpressPair(ctx);
    if (!pair) return;

    const req = pair.req as Request;
    const res = pair.res as Response;
    const hosted = this.readHostedAccessPayload(req);
    // Only the actual provider session, not an RP hint, establishes the account.
    const accountId = ctx.oidc?.session?.accountId;
    const params = ctx.oidc?.params as { logout?: string } | undefined;
    const confirmed = params?.logout === 'yes' || params?.logout === 'all';

    // Cookie clearing must be synchronous, before the provider redirects.
    if (!confirmed) return;
    this.cookieService.clearUserTokens(res);

    if (!hosted || !accountId || hosted.sub !== accountId) return;

    const all =
      params?.logout === 'all' &&
      isAllDevicesLogoutState(readEndSessionLogoutState(ctx));

    void this.revokeHostedSession(
      hosted,
      all,
      req.ip ?? ctx.ip ?? null,
    );
  }

  private readHostedAccessPayload(req: Request): HostedAccessPayload | undefined {
    const raw = req.cookies?.userAccessToken;
    if (typeof raw !== 'string' || !raw.trim()) return undefined;

    try {
      const payload = this.jwtService.verify<HostedAccessPayload>(raw.trim(), {
        secret: this.appEnv.JWT_USER_ACCESS_SECRET,
        algorithms: ['HS256'],
      });
      if (
        payload.role !== 'user' ||
        typeof payload.sub !== 'string' ||
        !payload.sub ||
        typeof payload.sessionId !== 'string' ||
        !payload.sessionId ||
        typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp)
      ) return undefined;
      return payload;
    } catch {
      return undefined;
    }
  }

  private async revokeHostedSession(
    hosted: HostedAccessPayload,
    all: boolean,
    ip: string | null,
  ): Promise<void> {
    try {
      const record = await this.userSessionService.getSessionWithUser(hosted.sessionId);
      if (
        !record ||
        record.user.id !== hosted.sub ||
        record.session.userId !== hosted.sub ||
        !this.userSessionService.isSessionActive(record.session)
      ) return;

      if (all) {
        await this.userAuthService.logoutAllActiveSessions(hosted.sub, ip);
      } else {
        await this.userAuthService.logout(hosted.sessionId, hosted.sub, ip);
      }
    } catch {
      this.logger.warn('Failed to revoke verified hosted login session during OIDC end_session');
    }
  }
}
