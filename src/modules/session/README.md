# Session module

Session persistence for platform admins and end users.

**Schema:** `src/_db/drizzle/schema/session/`

## Tables

### `admin_sessions` (F6)

| Field | Notes |
|-------|-------|
| `admin_id` | FK → `platform_admins` |
| `device_info` | JSONB user-agent / device metadata |
| `ip` | `inet`, nullable |
| `refresh_token_hash` | Hashed refresh token |
| `revoked_at` | Set on logout / revocation |
| `expires_at` | Session expiry |

### `user_sessions` (F16)

Same shape as admin sessions; `user_id` FK → `users`.

## Refresh token rotation (users and admins)

On `POST /api/v1/auth/refresh`, a **new refresh JWT** is issued and `refresh_token_hash` is updated. The previous refresh token becomes invalid (rotation). Admin refresh (`POST /api/v1/admin/auth/refresh`) uses the same compare-and-swap rotation with a unique JWT ID. Both refresh endpoints require the corresponding XSRF cookie and header. REST access guards validate access credentials without implicit rotation. The hosted OIDC bridge retains its separate login-resume behavior. Only one competing refresh succeeds; the loser must use current credentials or authenticate again. No replay grace or refresh-token reuse is introduced.

## Active session lifecycle

A session is active only when it is unrevoked and its absolute expiry is in the future. Active-session queries, counts, and user bulk revocation use this definition. Hosted access guards and the OIDC login bridge validate the token role, subject, session ownership, and account eligibility before accepting a session. Refresh does not extend the database session expiry.

## Repositories

- `AdminSessionRepository` / `AdminSessionService`
- `UserSessionRepository` / `UserSessionService`

## Browser and deployment contract

Both Aponika frontends isolate SSR refresh by incoming request and credential snapshot. Browser requests coalesce within a tab and, when Web Locks are available on the same origin, recheck the session under a shared lock before refreshing. Separate SSR requests, different origins, and browsers without Web Locks are not covered by that browser lock. PostgreSQL compare-and-swap remains authoritative: a stale refresh is never accepted, even if this means one competing request needs retry or reauthentication.

Deploy matching frontend and issuer versions together: protected REST endpoints no longer refresh implicitly. Explicit refresh requires the role-specific XSRF header. Existing sessions without the matching XSRF cookie must sign in again. Production cookies use Secure, HttpOnly credentials and SameSite=Lax; configure a host-only cookie where compatible with routing, or the narrowest fully trusted shared domain for SSR. Never share that domain with untrusted tenant applications. HTTPS and trusted reverse proxies are required. API identity responses must not be cached.
