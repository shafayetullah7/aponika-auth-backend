# Account module

Authenticated account read/update for the auth frontend settings page.

All routes require `UserAuthGuard` (session cookies + CSRF on state-changing methods).

## Routes

| Method | Path | Body |
|--------|------|------|
| `GET` | `/api/v1/account/me` | — |
| `PATCH` | `/api/v1/account/profile` | `{ "name": "Jane Doe" }` |
| `POST` | `/api/v1/account/change-password` | `{ "currentPassword": "...", "newPassword": "..." }` |

`newPassword` uses the shared `passwordSchema` (min 8, upper/lower/digit/special).

Wrong current password → `401` + `INVALID_CREDENTIALS`.

A successful password change retires all existing hosted sessions, OAuth grants and pending reset authorization in one transaction with the credential update and audit. The current browser is signed out; authenticate with the new password. A stale credential or revoked session is rejected inside the transaction.
