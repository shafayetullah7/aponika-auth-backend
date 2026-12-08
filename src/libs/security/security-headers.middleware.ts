import type { Request, Response, NextFunction } from 'express';
import { AppEnvService } from '@/libs/config/app-env.service';

export function applySecurityHeaders(
  appEnv: AppEnvService,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    // Hosted identity and operator data must not be cached by shared intermediaries.
    if (/^\/api\/v1\/(auth|admin|account|oauth|password-reset)(?:\/|$)/.test(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');

    if (appEnv.NODE_ENV === 'production') {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains',
      );
    }

    next();
  };
}
