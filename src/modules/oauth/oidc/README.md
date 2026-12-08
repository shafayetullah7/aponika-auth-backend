# OIDC provider module (F21–F28)

NestJS integration for [`oidc-provider`](https://github.com/panva/node-oidc-provider) per [ADR-001](../../../docs/adr/ADR-001-oidc-provider-strategy.md).

**How to navigate the code:** [CODE_FLOW.md](./CODE_FLOW.md) — lifecycle diagrams, logical groups, and a debugging guide. For error/edge-case coverage see [ERROR_HANDLING_AUDIT.md](./ERROR_HANDLING_AUDIT.md).

## Entry points

| File | Role |
|------|------|
| `oidc.module.ts` | NestJS module — providers, `OidcConsentController`, exports |
| `oidc.service.ts` | Init on boot; mount Express middleware + `/interaction/:uid` |
| `src/main.ts` | Global prefix exclusions; calls `mountOnExpress()` |

Exported for other modules: `OidcService`, `OidcClientRegistry`, `OidcJwksService`.

## HTTP mount

OIDC routes are mounted at the **issuer root** (not under `/api`):

| Endpoint | Path |
|----------|------|
| OpenID Configuration | `/.well-known/openid-configuration` |
| JWKS | `/jwks` |
| Authorization | `/auth` |
| Interaction resume | `/interaction/:uid` |
| Token | `/token` |
| End session | `/session/end` |

Path constants and prefix exclusions: `provider/oidc-routes.constants.ts`.

## Code map (by flow)

Files are listed in **runtime order**, not alphabetically. Full detail: [CODE_FLOW.md](./CODE_FLOW.md).

### Boot

| File | Role |
|------|------|
| `boot/oidc-boot.config.ts` | Fail-fast issuer / JWKS path validation at boot |
| `boot/oidc-issuer.validation.ts` | Issuer URL validation |
| `boot/oidc-jwks.service.ts` | Load RS256 PEM → signing JWKS; public key strip |

### Provider

| File | Role |
|------|------|
| `provider/oidc-provider.factory.ts` | Dynamic ESM import + Provider construction |
| `provider/oidc-provider.types.ts` | Provider event/context types |
| `provider/oidc-routes.constants.ts` | Protocol paths, global prefix exclusions, path helpers |
| `provider/oidc-adapter.factory.ts` | `Client` adapter + postgres (runtime) or memory (`NODE_ENV=test`) |
| `provider/oidc-postgres.adapter.ts` | Postgres-backed oidc-provider storage adapter |
| `provider/oidc-provider-storage.repository.ts` | `oidc_provider_storage` table access |
| `provider/oidc-client.adapter.ts` | `Client` storage adapter `find()` |

### Client resolution

| File | Role |
|------|------|
| `client/oidc-client.mapper.ts` | `oauth_clients` row → oidc-provider Client payload |
| `client/oidc-client.registry.ts` | Read-through cache (60s TTL) |

1. oidc-provider requests client by `client_id`
2. `OidcClientAdapter.find()` → `OidcClientRegistry`
3. Cache miss → `OAuthClientRepository.findByClientIdWithUris()`
4. `mapOAuthClientToOidcPayload()` — disabled clients return `undefined`

Confidential client secrets are stored hashed in DB; creating confidential clients is rejected until token-endpoint secret auth is implemented.

### Login and authorize (F23, F27)

| File | Role |
|------|------|
| `login/oidc-interaction.service.ts` | `/interaction/:uid` resume + login redirect |
| `login/oidc-interaction-request.util.ts` | Interaction request/response helpers |
| `login/oidc-user-session.bridge.ts` | F16 cookie session → OIDC login |
| `login/oidc-account.service.ts` | `findAccount` + OIDC claims |
| `login/oidc-hosted-error.service.ts` | `renderError` → auth frontend `/oauth/error` |

The provider account resolver rejects suspended users and accounts without verified email, including when resolving identities for token operations.

Unauthenticated users are sent to the auth frontend login; after F16 session cookies are present, `/interaction/:uid` completes login.

`COOKIE_DOMAIN=localhost` shares F16 cookies across issuer and auth UI ports. Authorize errors that cannot redirect to the client go to `{AUTH_FRONTEND_URL}/oauth/error`.

### Consent (F26)

| File | Role |
|------|------|
| `consent/oidc-consent-grant.service.ts` | Grants, remembered consent, first-party auto-consent |
| `consent/oidc-consent.controller.ts` | API for auth frontend consent UI |

Third-party clients redirect to `/consent` on the auth frontend; `trusted_first_party` clients auto-consent. Remembered consent skips the prompt via `loadExistingGrant`.

### Token (F24, F25)

| File | Role |
|------|------|
| `token/oidc-resource.config.ts` | Resource indicators → JWT access tokens (`aud`, RS256) |
| `token/oidc-token-claims.service.ts` | `extraTokenClaims` (`email`, `email_verified` on access tokens) |
| `token/oidc-token-rate-limiter.service.ts` | Rate limit on `POST /token` |
| `token/oidc-token-audit.listener.ts` | `grant.success` → `oidc.token.issued` audit |

`POST /token` with `authorization_code` + PKCE issues JWT access token (`aud` = `OIDC_DEFAULT_RESOURCE`), `id_token`, and refresh token. See `scripts/oidc-pkce-token-exchange.sh`.

`grant_type=refresh_token` rotates refresh tokens; reuse detection revokes the grant family. TTLs: `OIDC_ACCESS_TOKEN_TTL`, `OIDC_REFRESH_TOKEN_TTL`.

### Logout (F28)

| File | Role |
|------|------|
| `logout/oidc-logout-ui.service.ts` | RP-initiated logout UI (auto-submit confirm) |
| `logout/oidc-end-session.listener.ts` | `end_session.success` → clear hosted cookies; verified hosted credentials plus explicit all-device confirmation retire existing PostgreSQL provider grants and sessions, then revoke active F16 sessions |

`GET/POST /session/end` for RP-initiated logout; `post_logout_redirect_uri` must be registered per client.

For browser-only logout, the listener revokes the verified hosted session only; other devices are not explicitly revoked. For all-device logout, a verified matching hosted session and explicit confirmation are both required. The PostgreSQL adapter retires existing account-owned grants and provider sessions under its mutation lock, including revocation markers that reject stale writes to retired IDs. Cookies are cleared only after the hosted work completes successfully. Remembered consent is not erased. The in-memory test backend does not provide distributed account revocation.

Limits: the provider's initial protocol logout happens before the listener; the subsequent account-wide provider retirement, hosted-session revocation and audit share one database transaction and roll back together on failure. The initial protocol logout itself cannot be rolled back by that transaction. Retired grant, session and account-bound interaction IDs cannot be reused. PostgreSQL-backed provider and hosted interaction requests capture the current authorization generation before their work starts. An account-wide logout advances the generation in the same transaction; adapter writes for that account from older requests are rejected, including writes to new grant IDs. A new authenticated request can authorize again. This fence does not turn the whole HTTP response into a database transaction.

### Account security transitions

Hosted login verifies the password outside the transaction, then acquires the account-scoped transaction lock and re-reads the account and password hash before issuing a session. Session insertion, refresh-hash initialization and successful-login audit commit together. Password reset, suspension and bulk hosted logout use the same lock. Lock order is provider mutation lock, then hosted-account lock; login takes only the hosted-account lock. A new valid login after a completed logout is permitted. Existing requests already authorized before revocation are not cancelled.

Password reset and admin suspension now use the account-wide provider revocation transaction. Hosted sessions and OIDC grants are retired alongside the password or status change; a failed transaction rolls back the changes. A reset access token is tied to the current OTP attempt and consumes it atomically before updating the password. Replacement OTPs and completed resets invalidate old access tokens. Reactivation does not restore retired grant IDs. Existing offline JWTs still require online enforcement for immediate invalidation.

Consent withdrawal retires stored grants and pending account-bound interactions for the selected application only, and atomically removes remembered consent. Disabling an OAuth client retires its grants across accounts and prevents new provider writes; re-enabling permits fresh authorization, not restoration of retired grants. Scoped generation markers reject requests started before the change, including stale remembered-consent writes. Hosted sessions for unrelated applications are preserved. Trusted first-party applications may authorize again under their existing consent policy. Client status changes performed outside the service are not covered by the marker contract.

### Revocation and retention policy

- Retain grant, session and interaction revocation markers indefinitely for now: no verified maximum lifetime for stale writers has been established. Do not delete markers based only on token expiry. Retain account generation records and the global counter; never reset them independently. Monitor marker counts and database size before introducing a bounded cleanup policy.
- Provider revocation removes stored authorization codes and refresh tokens, and prevents subsequent refresh for retired grants. A self-contained access JWT verified offline by a resource server remains valid until its expiry. Keep access-token TTL short; immediate revocation requires an online, fail-closed check at each resource server (for example, a verified introspection or revocation-state contract). Do not claim offline signature verification enforces logout. Aponika provides a first-party bearer-token status endpoint `POST /api/v1/oauth/token/status` (not RFC 7662 introspection). It returns 204 only for a correctly signed default-resource access JWT with a current account generation and live matching grant, 401 for invalid/revoked/legacy credentials, and 503 for unavailable verification/state. It returns no identity data and must not be cached. Production uses PostgreSQL. Deploy this issuer before enabling consumer enforcement; old access JWTs without the signed claims must be refreshed or replaced. Protect the internal route and JWKS access using deployment rate limits and TLS/private networking. The status route also has a process-local fixed-window budget (OIDC_STATUS_MAX_REQUESTS_PER_MINUTE, default 6000) and concurrency cap (OIDC_STATUS_MAX_IN_FLIGHT, default 32), with no queue and no untrusted forwarded-IP keys. Rate exhaustion returns 429; concurrency saturation returns 503. These are aggregate per-instance overload safeguards, not a distributed fairness mechanism. Tune them against load testing and restrict the route to trusted consumers at the reverse proxy. Byte Forge treats either overload response as unavailable. An already-authorized in-flight resource operation is not retroactively cancelled.
- Account-bound pending interactions are retired with the account. Unbound login interactions can still be used with new valid hosted credentials. Remembered consent remains independent of logout.

The browser-only confirm page auto-submits with `form.submit()`. That does **not** include button values, so `logoutSource` injects a hidden `logout=yes` field. Without it, oidc-provider keeps the SSO session and the next authorize is silent.

## Boot requirements

| Env | Dev | Production |
|-----|-----|------------|
| `OIDC_ISSUER` | Required, no trailing slash | Required |
| `OIDC_JWKS_PRIVATE_KEY_PATH` | Optional (library dev keystore) | **Required** |
| `OIDC_COOKIE_KEYS` | Dev default (not the JWT secret) | **Required**, comma-separated, must not reuse `JWT_USER_ACCESS_SECRET` |

Generate a dev signing key:

```bash
bash scripts/generate-oidc-signing-key.sh
```

See [INTEGRATION.md](../../../docs/INTEGRATION.md) §8 for rotation runbook.
