import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PlatformAdminStatusEnum } from '@/_db/drizzle/enum/platform-admin-status.enum';
import { AppEnvService } from '@/libs/config/app-env.service';
import { assertHostedCsrf } from '@/libs/security/hosted-csrf';
import { AuthenticatedPlatformAdmin } from '@/libs/types/authenticated-platform-admin.type';
import { AdminSessionService } from '@/modules/session/admin-session.service';

type AdminJwtPayload = {
  sub: string;
  sessionId: string;
  role: string;
};

type RequestWithAdmin = Request & {
  platformAdmin?: AuthenticatedPlatformAdmin;
};

@Injectable()
export class PlatformAdminAuthGuard implements CanActivate {
  constructor(
    private readonly adminSessionService: AdminSessionService,
    private readonly jwtService: JwtService,
    private readonly appEnv: AppEnvService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAdmin>();

    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) assertHostedCsrf(request, 'xsrf-token');

    const payload = await this.resolveJwtPayload(request);
    const sessionWithAdmin = await this.adminSessionService.getSessionWithAdmin(
      payload.sessionId,
    );

    if (
      !sessionWithAdmin ||
      payload.role !== 'admin' ||
      payload.sub !== sessionWithAdmin.admin.id ||
      sessionWithAdmin.session.adminId !== sessionWithAdmin.admin.id ||
      sessionWithAdmin.admin.status === PlatformAdminStatusEnum.SUSPENDED
    ) {
      throw new UnauthorizedException('Invalid session');
    }

    if (!this.adminSessionService.isSessionActive(sessionWithAdmin.session)) {
      throw new UnauthorizedException('Session expired');
    }

    request.platformAdmin = sessionWithAdmin;
    return true;
  }

  private async resolveJwtPayload(request: Request): Promise<AdminJwtPayload> {
    const accessToken = request.cookies?.adminAccessToken;
    if (typeof accessToken !== 'string' || !accessToken) throw new UnauthorizedException('Authentication required');
    try {
      return await this.jwtService.verifyAsync<AdminJwtPayload>(accessToken, {
        secret: this.appEnv.JWT_ADMIN_ACCESS_SECRET,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }
}
