import { Controller, Header, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { OidcAccessStatusService } from './oidc-access-status.service';

@Controller({ path: 'oauth/token', version: '1' })
export class OidcAccessStatusController {
  constructor(private readonly status: OidcAccessStatusService) {}

  @Post('status')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async check(@Headers('authorization') authorization?: string): Promise<void> {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? '');
    if (!match) throw new UnauthorizedException('Bearer token required');
    await this.status.assertActive(match[1]);
  }
}
