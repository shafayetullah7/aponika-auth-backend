# Phase 6.6 — Architecture verification

## Scope and invariants

This application remains an identity-platform modular monolith. Marketplace RBAC, catalog, shop, inventory, orders, payments, and subscriptions belong to consumer applications. No database schema, HTTP endpoint, token contract, cache lifetime, or dependency version changes are required for this boundary refactor.

## Module dependency correction

OAuthModule owns client registration, client metadata, remembered consent and the shared OidcClientRegistry provider. OidcModule imports OAuthModule for these contracts and owns the protocol provider, interactions, key loading and issuer endpoints. OAuthModule no longer imports or re-exports OidcModule. Both client administration and the provider use the same registry instance: invalidating the registry after client updates continues to affect protocol lookups. SessionModule and OAuthModule depend on the narrow OidcStorageModule, not on the protocol runtime.

## Verification gates

The existing PostgreSQL security workflow now checks the static Nest module graph and complete unit suite, in addition to cross-connection and HTTP regressions, compilation and full application startup. The graph check detects literal local module import cycles, including forwardRef and static module factory calls; it is not a full runtime provider or file dependency graph. Review module edges alongside startup results. Do not claim the new head is verified until CI completes.

## Remaining review

- Audit repository exports and foreign persistence imports separately from type-only DTO contracts.
- Keep account security transitions in one PostgreSQL transaction with provider-before-hosted lock ordering. Do not split transactional behavior solely to remove an import.
- Validate shared cookie, refresh, online token status and issuer/resource contracts against the consumer applications. Phase 6.5 release gates remain applicable.
- Production migration history and upgrade rehearsal, load testing, and distributed refresh behavior remain deployment constraints.
