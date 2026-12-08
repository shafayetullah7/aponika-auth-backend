# Phase 6.5 authentication lifecycle — release checklist

## Code contract

- PostgreSQL is the production OIDC store. Hosted user and admin refresh tokens rotate atomically and have absolute session expiry. REST refresh is explicit and CSRF protected.
- Account logout, password reset, password change and account suspension retire existing provider grants and hosted sessions. Client disable and consent withdrawal retire only the relevant grant scope. Stale authorization writes are rejected by generation fences.
- Browser clients distinguish 401 from outages and use request-scoped SSR refresh coordination, browser single-flight and same-origin Web Locks where supported. No replay grace or cross-user token sharing.
- Online access status is a first-party contract, not standard introspection. Byte Forge validates signed JWTs locally before checking the issuer. No positive status caching.

## Release gates (operator-owned)

1. Capture final CI run links for every dev head; require successful builds, security regression tests and full startup.
2. Generate, review and preserve the production-specific Drizzle migration history. This repository ignores migration files; disposable CI generates a fresh baseline, which is not a production upgrade verification. Back up and rehearse upgrades against a restored database.
3. Deploy PostgreSQL-backed issuer and both matching Aponika frontends together. Use HTTPS, dedicated trusted cookie domains, non-reused JWT and OIDC cookie keys, and a shared stable RSA signing key across provider instances. Do not route untrusted tenant sites through the cookie domain.
4. Validate login, refresh, logout, password change/reset, OAuth consent, suspension and reactivation in a staging browser with multiple tabs and instances. Confirm refresh XSRF cookies and SSR cookie forwarding.
5. Deploy Byte Forge consumer compatibility code and verify the issuer status endpoint from its private network. Set OIDC_REQUIRE_ONLINE_TOKEN_STATUS=true only after that verification and replacement of legacy JWTs. This is necessary for immediate revocation at the resource server.
6. Restrict the online status route at the reverse proxy, configure trusted origins, and load test status budgets. Rate and in-flight defaults are not capacity guarantees.
7. Monitor database growth, generation counters, marker counts, issuer latency, 401/429/503 rates and refresh conflicts. Keep revocation markers indefinitely until a defensible stale-writer retention bound exists. Never reset counters independently.

## Known boundaries

- A protocol logout already completed by oidc-provider is not rolled back by later hosted cleanup. The latter is transactional and reports failure.
- Offline JWTs and operations authorized before revocation are not retroactively cancelled. Immediate revocation requires consumer enforcement.
- Web Locks are browser-origin scoped and do not serialize independent SSR requests or other origins. Strict rotation may require retry or sign-in on a race; no unsafe token replay fallback.
- Direct database edits bypass service-level transition rules. Shared cookie domain requires all sibling origins to be trusted. Production load testing and upgrade rehearsal require the actual deployment environment.
- Tests and docs do not themselves deploy configuration or merge dev into main.
