import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { AppEnvService } from '@/libs/config/app-env.service';
import { verifyPassword } from '@/libs/crypto/password';
import { CookieService } from '@/libs/cookie/cookie.service';
import { UserAuthService } from '@/modules/user-auth/user-auth.service';
import { UserSessionService } from '@/modules/session/user-session.service';
import { OidcProviderStorageRepository } from '../provider/oidc-provider-storage.repository';
import { revokeOidcAccount } from '../provider/oidc-postgres.adapter';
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
  private readonly completion = new WeakMap<object, Promise<boolean>>();

  constructor(
    private readonly userAuthService: UserAuthService,
    private readonly cookieService: CookieService,
    private readonly jwtService: JwtService,
    private readonly appEnv: AppEnvService,
    private readonly userSessionService: UserSessionService,
    private readonly storageRepository: OidcProviderStorageRepository,
  ) {}

  attach(provider: OidcProviderInstance): void {
    // Provider.use installs middleware before its route executor in 9.11.3.
    // Await the work recorded by the synchronous success event before Koa
    // sends the redirect. A failed database operation must not signal success.
    provider.use(async (ctx, next) => {
      await next();
      const pending = this.completion.get(ctx);
      if (!pending) return;
      try {
        if (!(await pending)) {
          const response = ctx as {
            status: number;
            body: unknown;
            remove: (name: string) => void;
          };
          response.remove('Location');
          response.status = 503;
          response.body = { error: 'temporarily_unavailable', error_description: 'Hosted logout could not be completed' };
        }
      } finally {
        this.completion.delete(ctx);
      }
    });
    provider.on('end_session.success', (ctx) => {
      if (isOidcEndSessionSuccessContext(ctx)) {
        this.completion.set(ctx, this.handleEndSessionSuccess(ctx));
      }
    });
  }

  private async handleEndSessionSuccess(ctx: unknown): Promise<boolean> {
    if (!isOidcEndSessionSuccessContext(ctx)) return true;
    const pair = readOidcExpressPair(ctx);
    if (!pair) return true;
    const req = pair.req as Request;
    const res = pair.res as Response;
    const accountId = ctx.oidc?.session?.accountId;
    const params = ctx.oidc?.params as { logout?: string } | undefined;
    if (params?.logout !== 'yes' && params?.logout !== 'all') return true;
    if (!accountId) {
      this.cookieService.clearUserTokens(res);
      return true;
    }

    const all = params.logout === 'all' &&
      isAllDevicesLogoutState(readEndSessionLogoutState(ctx));
    try {
      const access = this.readHostedAccessPayload(req);
      let hosted = access?.sub === accountId ? access : undefined;
      // An expired access cookie is not authority. A still-valid refresh
      // cookie must match the currently stored hash, without issuing tokens.
      const rawRefresh = req.cookies?.userRefreshToken;
      if (!hosted && typeof rawRefresh === 'string' && rawRefresh) {
        const refresh = this.readHostedPayload(rawRefresh, this.appEnv.JWT_USER_REFRESH_SECRET);
        if (refresh?.sub === accountId) {
          const record = await this.userSessionService.getSessionWithUser(refresh.sessionId);
          if (record && record.user.id === accountId &&
              record.session.userId === accountId &&
              this.userSessionService.isSessionActive(record.session) &&
              await verifyPassword(rawRefresh, record.session.refreshTokenHash)) {
            hosted = refresh;
          }
        }
      }
      const completed = !hosted || await this.revokeHostedSession(hosted, all, req.ip ?? ctx.ip ?? null);
      if (completed) this.cookieService.clearUserTokens(res);
      return completed;
    } catch {
      this.logger.warn('Failed to complete verified hosted logout');
      return false;
    }
  }

  private readHostedAccessPayload(req: Request): HostedAccessPayload | undefined {
    const raw = req.cookies?.userAccessToken;
    if (typeof raw !== 'string' || !raw.trim()) return undefined;

    return this.readHostedPayload(raw.trim(), this.appEnv.JWT_USER_ACCESS_SECRET);
  }

  private readHostedPayload(raw: string, secret: string): HostedAccessPayload | undefined {
    try {
      const payload = this.jwtService.verify<HostedAccessPayload>(raw, {
        secret,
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
  ): Promise<boolean> {
    try {
      const record = await this.userSessionService.getSessionWithUser(hosted.sessionId);
      if (
        !record ||
        record.user.id !== hosted.sub ||
        record.session.userId !== hosted.sub ||
        !this.userSessionService.isSessionActive(record.session)
      ) return true;

      if (all) {
        // Retire provider grants and hosted credentials in one transaction.
        // Memory storage is an isolated test backend, not an account-wide store.
        const backend = this.appEnv.OIDC_STORAGE_BACKEND ??
          (this.appEnv.NODE_ENV === 'test' ? 'memory' : 'postgres');
        if (backend === 'postgres') {
          await revokeOidcAccount(this.storageRepository, hosted.sub, (tx) =>
            this.userAuthService.logoutAllActiveSessions(hosted.sub, ip, tx),
          );
        } else if (this.appEnv.NODE_ENV !== 'test') {
          throw new Error('Account-wide logout requires PostgreSQL OIDC storage');
        } else {
          await this.userAuthService.logoutAllActiveSessions(hosted.sub, ip);
        }
      } else {
        await this.userAuthService.logout(hosted.sessionId, hosted.sub, ip);
      }
      return true;
    } catch {
      this.logger.warn('Failed to revoke verified hosted login session during OIDC end_session');
      return false;
    }
  }
}
