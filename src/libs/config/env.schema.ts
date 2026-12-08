import { z } from 'zod';

const jwtSecret = z.string().min(32, 'JWT secrets must be at least 32 characters');

/** Dev-only OIDC cookie signing key — must not match JWT_USER_ACCESS_SECRET. */
export const OIDC_COOKIE_KEYS_DEV_DEFAULT =
  'dev-oidc-cookie-signing-key-do-not-use-in-prod';

export function parseOidcCookieKeys(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return [];
  }

  return raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
}

const durationString = z
  .string()
  .regex(/^\d+[smhd]$/, 'Expected duration like 15m, 7d, 1h');

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number(),
  APP_EXTERNAL_PORT: z.coerce.number(),
  APP_NAME: z.string().min(1),

  DB_HOST: z.string(),
  DB_PORT: z.coerce.number(),
  DB_USER: z.string(),
  DB_PASSWORD: z.string(),
  DB_NAME: z.string(),
  DB_SSL: z.enum(['true', 'false']).default('false'),
  DB_EXTERNAL_PORT: z.coerce.number(),

  CORS_ORIGINS: z.string().min(1),

  /** OIDC issuer URL (discovery, iss claim). No trailing slash. */
  OIDC_ISSUER: z.string().url(),

  /** OIDC access token TTL in seconds (default 15 minutes). */
  OIDC_ACCESS_TOKEN_TTL: z.coerce.number().int().positive().default(900),

  /** OIDC refresh token TTL in seconds (default 7 days). */
  OIDC_REFRESH_TOKEN_TTL: z.coerce.number().int().positive().default(604_800),

  /** OIDC interaction TTL in seconds (default 1 hour). */
  OIDC_INTERACTION_TTL: z.coerce.number().int().positive().default(3600),

  /** OIDC ephemeral artifact storage (`memory` for tests, `postgres` otherwise). */
  OIDC_STORAGE_BACKEND: z.enum(['memory', 'postgres']).optional(),

  OIDC_STATUS_MAX_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(6000),
  OIDC_STATUS_MAX_IN_FLIGHT: z.coerce.number().int().positive().default(32),

  /**
   * Default resource indicator / JWT `aud` for access tokens (Byte Forge API in dev).
   */
  OIDC_DEFAULT_RESOURCE: z
    .string()
    .url()
    .default('http://localhost:3005'),

  /**
   * Path to RS256 private key PEM for OIDC JWKS (F21+).
   * Optional in dev until keys are generated.
   */
  OIDC_JWKS_PRIVATE_KEY_PATH: z.string().optional().default(''),

  /**
   * Comma-separated keys for signing OIDC session/interaction cookies.
   * Must not reuse JWT_USER_ACCESS_SECRET. Required in production.
   */
  OIDC_COOKIE_KEYS: z.string().optional(),

  COOKIE_DOMAIN: z.string().min(1),
  SESSION_MAX_AGE: z.coerce.number().int().positive(),

  JWT_ADMIN_ACCESS_SECRET: jwtSecret,
  JWT_ADMIN_ACCESS_EXP: durationString.default('15m'),
  JWT_ADMIN_REFRESH_SECRET: jwtSecret,
  JWT_ADMIN_REFRESH_EXP: durationString.default('7d'),

  JWT_USER_ACCESS_SECRET: jwtSecret,
  JWT_USER_ACCESS_EXP: durationString.default('15m'),
  JWT_USER_REFRESH_SECRET: jwtSecret,
  JWT_USER_REFRESH_EXP: durationString.default('7d'),

  JWT_SECRET_RESET_REQUEST: jwtSecret,
  JWT_SECRET_RESET_ACCESS: jwtSecret,

  /** Gatekeeper inbox for admin registration OTP (F5). */
  ADMIN_REGISTRATION_OTP_EMAIL: z.string().email(),

  /** Mail delivery — `gmail` and `smtp` use nodemailer; `console` logs to server. */
  MAIL_PROVIDER: z.enum(['gmail', 'smtp', 'console']).default('console'),

  MAIL_HOST: z.string().default('smtp.gmail.com'),
  MAIL_PORT: z.coerce.number().int().positive().default(587),
  MAIL_SECURE: z.string().default('false'),
  MAIL_USER: z.string().optional().default(''),
  MAIL_PASSWORD: z.string().optional().default(''),
  MAIL_FROM_NAME: z.string().default('Aponika'),
  MAIL_FROM_EMAIL: z.string().email().default('noreply@aponika.com'),

  /** Auth frontend base URL for verification links (no trailing slash). */
  AUTH_FRONTEND_URL: z.string().url().default('http://localhost:3011'),
}).superRefine((data, ctx) => {
  if (data.NODE_ENV === 'production') {
    if (data.OIDC_STORAGE_BACKEND === 'memory') {
      ctx.addIssue({ code: 'custom', path: ['OIDC_STORAGE_BACKEND'], message: 'Production requires PostgreSQL OIDC storage' });
    }
    const cookieKeys = parseOidcCookieKeys(data.OIDC_COOKIE_KEYS);
    if (cookieKeys.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'OIDC_COOKIE_KEYS is required when NODE_ENV=production',
        path: ['OIDC_COOKIE_KEYS'],
      });
    }

    if (cookieKeys.includes(data.JWT_USER_ACCESS_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'OIDC_COOKIE_KEYS must not reuse JWT_USER_ACCESS_SECRET',
        path: ['OIDC_COOKIE_KEYS'],
      });
    }
  }

  const requiresSmtp =
    data.MAIL_PROVIDER === 'smtp' || data.MAIL_PROVIDER === 'gmail';

  if (!requiresSmtp) {
    return;
  }

  if (!data.MAIL_USER?.trim()) {
    ctx.addIssue({
      code: 'custom',
      message: 'MAIL_USER is required when MAIL_PROVIDER is gmail or smtp',
      path: ['MAIL_USER'],
    });
  }

  if (!data.MAIL_PASSWORD?.trim()) {
    ctx.addIssue({
      code: 'custom',
      message: 'MAIL_PASSWORD is required when MAIL_PROVIDER is gmail or smtp',
      path: ['MAIL_PASSWORD'],
    });
  }
});

export type AppEnv = z.infer<typeof envSchema>;
