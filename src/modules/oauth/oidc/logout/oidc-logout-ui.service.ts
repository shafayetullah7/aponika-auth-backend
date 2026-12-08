import { Injectable, Logger } from '@nestjs/common';
import { AppEnvService } from '@/libs/config/app-env.service';
import { isAllDevicesLogoutState, readEndSessionLogoutState } from '../provider/oidc-provider.types';

type OidcLogoutHtmlContext = {
  type?: string;
  status?: number;
  body?: string;
  set?: (name: string, value: string) => void;
};

const LOGOUT_CONFIRM_FIELD =
  '<input type="hidden" name="logout" value="yes" />';

@Injectable()
export class OidcLogoutUiService {
  private readonly logger = new Logger(OidcLogoutUiService.name);

  constructor(private readonly appEnv: AppEnvService) {}

  /** Only current-browser logout is automatic; broader scope needs consent. */
  logoutSource = async (
    ctx: OidcLogoutHtmlContext,
    form: string,
  ): Promise<void> => {
    ctx.type = 'html';
    ctx.status = 200;
    ctx.set?.('X-Frame-Options', 'DENY');
    ctx.set?.('Content-Security-Policy', "frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    if (isAllDevicesLogoutState(readEndSessionLogoutState(ctx))) {
      ctx.body = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Confirm sign out</title></head>
<body>
  <h1>Sign out of Aponika</h1>
  <p>Choose whether to sign out of this browser or all your hosted login sessions.</p>
  ${form}
  <button type="submit" form="op.logoutForm" name="logout" value="yes">This browser only</button>
  <button type="submit" form="op.logoutForm" name="logout" value="all">Sign out of all devices</button>
</body>
</html>`;
      return;
    }
    ctx.body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Signing out</title>
</head>
<body>
  ${this.withLogoutConfirmation(form)}
  <noscript>
    <button type="submit" form="op.logoutForm" name="logout" value="yes">Sign out</button>
  </noscript>
  <script>document.getElementById('op.logoutForm').submit()</script>
</body>
</html>`;
  };

  /**
   * oidc-provider renders only the xsrf field; `logout=yes` normally comes from the
   * confirmation button. A scripted `form.submit()` drops button values, and without
   * `logout` the provider keeps the SSO session alive and only drops the calling
   * client's grant — so the next authorize would silently re-authenticate.
   */
  private withLogoutConfirmation(form: string): string {
    if (/name="logout"/.test(form)) {
      return form;
    }

    if (!form.includes('</form>')) {
      this.logger.error(
        'Unexpected end_session form markup: cannot inject logout confirmation, SSO session will survive logout',
      );
      return form;
    }

    return form.replace('</form>', `${LOGOUT_CONFIRM_FIELD}</form>`);
  }

  /** Shown when no post_logout_redirect_uri is registered. */
  postLogoutSuccessSource = async (ctx: OidcLogoutHtmlContext): Promise<void> => {
    const loginUrl = new URL('/login', this.appEnv.AUTH_FRONTEND_URL).toString();

    ctx.type = 'html';
    ctx.status = 200;
    ctx.body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Signed out</title>
</head>
<body>
  <p>You have been signed out.</p>
  <p><a href="${loginUrl}">Return to sign in</a></p>
</body>
</html>`;
  };
}
