import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { UserStatusEnum } from '@/_db/drizzle/enum';
import { AppEnvService } from '@/libs/config/app-env.service';
import { assertHostedCsrf } from '@/libs/security/hosted-csrf';
import { AuthenticatedUser } from '@/libs/types/authenticated-user.type';
import { UserSessionService } from '@/modules/session/user-session.service';

type UserJwtPayload = {
  sub: string;
  sessionId: string;
  role: string;
};

type RequestWithUser = Request & {
  authenticatedUser?: AuthenticatedUser;
};

@Injectable()
export class UserAuthGuard implements CanActivate {
  constructor(
    private readonly userSessionService: UserSessionService,
    private readonly jwtService: JwtService,
    private readonly appEnv: AppEnvService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();

    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) assertHostedCsrf(request, 'user-xsrf-token');

    const payload = await this.resolveJwtPayload(request);
    const sessionWithUser = await this.userSessionService.getSessionWithUser(
      payload.sessionId,
    );

    if (
      !sessionWithUser ||
      payload.role !== 'user' ||
      payload.sub !== sessionWithUser.user.id ||
      sessionWithUser.session.userId !== sessionWithUser.user.id ||
      sessionWithUser.user.status === UserStatusEnum.SUSPENDED ||
      !sessionWithUser.credential.emailVerified
    ) {
      throw new UnauthorizedException('Invalid session');
    }

    if (!this.userSessionService.isSessionActive(sessionWithUser.session)) {
      throw new UnauthorizedException('Session expired');
    }

    request.authenticatedUser = sessionWithUser;
    return true;
  }

  private async resolveJwtPayload(request: Request): Promise<UserJwtPayload> {
    const accessToken = request.cookies?.userAccessToken;
    if (typeof accessToken !== 'string' || !accessToken) throw new UnauthorizedException('Authentication required');
    try {
      return await this.jwtService.verifyAsync<UserJwtPayload>(accessToken, {
        secret: this.appEnv.JWT_USER_ACCESS_SECRET,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }
}
