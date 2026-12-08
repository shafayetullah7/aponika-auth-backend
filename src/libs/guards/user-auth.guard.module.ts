import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SessionModule } from '@/modules/session/session.module';
import { UserAuthGuard } from './user-auth.guard';

@Global()
@Module({
  imports: [
    JwtModule.register({}),
    SessionModule,
  ],
  providers: [UserAuthGuard],
  exports: [UserAuthGuard, JwtModule],
})
export class UserAuthGuardModule {}
