import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SessionModule } from '@/modules/session/session.module';
import { PlatformAdminAuthGuard } from './platform-admin-auth.guard';

@Global()
@Module({
  imports: [
    JwtModule.register({}),
    SessionModule,
  ],
  providers: [PlatformAdminAuthGuard],
  exports: [PlatformAdminAuthGuard, JwtModule],
})
export class PlatformAdminAuthGuardModule {}
