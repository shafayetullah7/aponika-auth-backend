import { Controller, Header, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { OidcStatusAdmissionService } from './oidc-status-admission.service';
import { OidcAccessStatusService } from './oidc-access-status.service';

@Controller({ path: 'oauth/token', version: '1' })
export class OidcAccessStatusController {
  constructor(
    private readonly status: OidcAccessStatusService,
    private readonly admission: OidcStatusAdmissionService,
  ) {}

  @Post('status')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async check(@Headers('authorization') authorization?: string): Promise<void> {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? '');
    if (!match || match[1].length > 8192) throw new UnauthorizedException('Invalid bearer credential');
    await this.admission.run(() => this.status.assertActive(match[1]));
  }
}
