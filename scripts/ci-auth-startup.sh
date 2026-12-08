#!/usr/bin/env bash
set -euo pipefail

# Disposable CI only. Never source production credentials.
[[ "${CI:-}" == true ]] || { echo "CI-only startup smoke test" >&2; exit 1; }
set -a
source .env.example
set +a
export NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER=oidc_ci DB_PASSWORD=oidc_ci DB_NAME=oidc_ci
# Earlier integration suites create minimal tables in oidc_ci.
# Exercise real migrations in a separate, fresh database instead.
node -e 'const { Client } = require("pg"); (async () => { const c = new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:"oidc_ci"}); await c.connect(); try { await c.query("CREATE DATABASE oidc_startup_ci"); } finally { await c.end(); } })().catch(e => { console.error(e); process.exitCode = 1; });'
export DB_NAME=oidc_startup_ci
# Migrations are deliberately ignored in this repository. Generate a disposable
# baseline from the checked-in schema; this is NOT a production upgrade test.
pnpm exec drizzle-kit generate --config=drizzle.config.ts --name=ci_startup
pnpm db:migrate
export OIDC_STORAGE_BACKEND=postgres
export PORT=3010 APP_EXTERNAL_PORT=3010 OIDC_ISSUER=http://localhost:3010
log="$(mktemp)"
node dist/main.js >"$log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; cat "$log"; rm -f "$log"' EXIT
ready=false
for attempt in $(seq 1 60); do
  kill -0 "$pid" 2>/dev/null || break
  if curl --silent --fail --max-time 2 http://localhost:3010/.well-known/openid-configuration > /dev/null; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]]
curl --silent --fail --max-time 5 http://localhost:3010/jwks > /dev/null
code="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' --request POST http://localhost:3010/api/v1/oauth/token/status)"
[[ "$code" == 401 ]]

# A cookie alone is not authority to rotate credentials. Both real mounted
# refresh routes must reject missing CSRF headers before token verification.
for pair in "auth userRefreshToken user-xsrf-token" "admin/auth adminRefreshToken xsrf-token"; do
  read -r route refresh xsrf <<< "$pair"
  code="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' --request POST --cookie "$refresh=invalid;$xsrf=nonce" "http://localhost:3010/api/v1/$route/refresh")"
  [[ "$code" == 403 ]]
  code="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' --request POST --cookie "$refresh=invalid;$xsrf=nonce" --header 'X-XSRF-TOKEN: nonce' "http://localhost:3010/api/v1/$route/refresh")"
  [[ "$code" == 401 ]]
done
