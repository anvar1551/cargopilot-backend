#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
dashboard=$(realpath "${1:?Supply the checked-out dashboard candidate}")
rollback=$(realpath "${2:?Supply the checked-out rollback candidate}")
out=$(mktemp -d)
docker=${DOCKER:-docker}
run="cp-manager-release-$(openssl rand -hex 6)"
label="cargopilot.disposable=$run"
db="$run-db"
redis="$run-redis"
api="$run-api"
candidate_image="$run-candidate"
rollback_image="$run-rollback"
web_pid=

cleanup() {
  local status=$? resource actual
  trap - EXIT
  if [ -n "$web_pid" ]; then kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true; fi
  if [ "$status" -ne 0 ]; then
    "$docker" logs "$api" > "$out/api-failure.log" 2>&1 </dev/null || true
    "$docker" logs "$db" > "$out/postgres-failure.log" 2>&1 </dev/null || true
  fi
  for resource in "$api" "$redis" "$db"; do
    actual=$("$docker" inspect --format '{{index .Config.Labels "cargopilot.disposable"}}' "$resource" 2>/dev/null </dev/null || true)
    if [ "$actual" = "$run" ]; then "$docker" rm -fv "$resource" </dev/null >/dev/null || status=1; fi
  done
  actual=$("$docker" network inspect --format '{{index .Labels "cargopilot.disposable"}}' "$run" 2>/dev/null </dev/null || true)
  if [ "$actual" = "$run" ]; then "$docker" network rm "$run" </dev/null >/dev/null || status=1; fi
  for resource in "$candidate_image" "$rollback_image"; do
    actual=$("$docker" image inspect --format '{{index .Config.Labels "cargopilot.disposable"}}' "$resource" 2>/dev/null </dev/null || true)
    if [ "$actual" = "$run" ]; then "$docker" image rm "$resource" </dev/null >/dev/null || status=1; fi
  done
  rm -f -- "$out/api.env" "$out/postgres.env"
  if [ "$status" -ne 0 ]; then
    printf 'Release verification failed at %s. Private logs: %s\n' "$stage" "$out" >&2
  else
    printf 'Release verification and cleanup passed. Private logs: %s\n' "$out"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stage='disposable PostgreSQL and Redis setup'
printf 'Disposable run label: %s\n' "$label"

migration_password=$(openssl rand -hex 24)
api_password=$(openssl rand -hex 24)
printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" > "$out/postgres.env"

"$docker" network create --label "$label" "$run" </dev/null >/dev/null
"$docker" run -d --name "$db" --network "$run" --label "$label" -p 127.0.0.1::5432 \
  --env-file "$out/postgres.env" -e POSTGRES_HOST_AUTH_METHOD=scram-sha-256 \
  postgis/postgis@sha256:d07ce3f06f657b6516c7511412232e97174d7e9dcf4c9fe520109b682b44a201 </dev/null >/dev/null
"$docker" run -d --name "$redis" --network "$run" --label "$label" -p 127.0.0.1::6379 \
  redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe \
  redis-server --save '' --appendonly no </dev/null >/dev/null
for _ in {1..40}; do
  if "$docker" exec "$db" pg_isready -h 127.0.0.1 -U postgres </dev/null >/dev/null; then break; fi
  sleep 1
done
"$docker" exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres > "$out/bootstrap.log" 2>&1 <<SQL
CREATE ROLE cp_release_migrate LOGIN CREATEROLE PASSWORD '$migration_password';
CREATE ROLE cp_native_app LOGIN NOINHERIT PASSWORD '$api_password';
CREATE ROLE cp_release_feedback NOLOGIN;
CREATE DATABASE cp_release OWNER cp_release_migrate TEMPLATE template0;
\connect cp_release
CREATE EXTENSION postgis;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL

mapped_port() { "$docker" port "$1" "$2/tcp" </dev/null | cut -d: -f2; }
pg_port=$(mapped_port "$db" 5432)
redis_port=$(mapped_port "$redis" 6379)
migration_url="postgresql://cp_release_migrate:$migration_password@127.0.0.1:$pg_port/cp_release"
api_url="postgresql://cp_native_app:$api_password@127.0.0.1:$pg_port/cp_release"
migrate_sql() {
  "$docker" exec -i -e PGPASSWORD="$migration_password" "$db" psql -X -h 127.0.0.1 -q -v ON_ERROR_STOP=1 -U cp_release_migrate -d cp_release "$@"
}
stage='Prisma and reviewed SQL'
cd "$root"
DATABASE_URL="$migration_url" DIRECT_URL="$migration_url" node_modules/.bin/prisma migrate deploy > "$out/prisma.log" 2>&1
(
  cd db/proposals/20261201-manager-delegation
  sha256sum --strict -c checksums.sha256
)
export CP_RELEASE_EMAIL='synthetic-release@example.invalid'
export CP_RELEASE_PASSWORD=$(openssl rand -hex 24)
export CP_RELEASE_MEMBERSHIP=$(node -p 'require("crypto").randomUUID()')
{
  migrate_sql < db/proposals/20261125-identity-security/001-fresh.sql
  migrate_sql < db/proposals/20261125-identity-security/003-business-fences.sql
  migrate_sql -v runtime_role=cp_native_app -v mail_feedback_role=cp_release_feedback \
    < db/proposals/20261127-security-mail/001-feedback.sql
  # Seed an ordinary pre-control business membership. The overlays then adopt the existing schema unchanged.
  DATABASE_URL="$migration_url" node scripts/release/business-smoke.cjs seed
  migrate_sql < db/proposals/20261129-platform-onboarding/001-control.sql
  migrate_sql < db/proposals/20261129-platform-onboarding/002-runtime.sql
  migrate_sql < db/proposals/20261130-privileged-maintenance/003-maintenance.sql
  migrate_sql < db/proposals/20261201-manager-delegation/004-managers.sql
  migrate_sql < scripts/release/api-smoke-grants.sql
  migrate_sql -v runtime_role=cp_native_app < db/proposals/20261125-identity-security/004-runtime-grants.sql
  migrate_sql < db/proposals/20261201-manager-delegation/005-business-runtime.sql
} > "$out/proposals.log" 2>&1
# Include the durable ledger metadata, not just the migration count.
ledger() {
  migrate_sql -Atc "SELECT count(*), md5(string_agg(row_to_json(m)::text, ',' ORDER BY migration_name)) FROM public.\"_prisma_migrations\" m" </dev/null
}
before=$(ledger)
printf 'Prisma migrations recorded: %s\n' "${before%%|*}"

stage='restricted admission and negative database controls'
check() { DATABASE_URL="$api_url" node scripts/release/manager-admission.cjs; }
expect_denial() {
  if check > "$out/negative.log" 2>&1; then
    echo 'Admission gate unexpectedly passed without a prerequisite' >&2
    exit 1
  fi
  grep -q 'Missing admission function or runtime grant' "$out/negative.log"
}
check
for function in 'manager_context(uuid)' 'manager_admits(uuid)' 'manager_target(uuid,uuid)' 'lock_manager(uuid)'; do
  migrate_sql -c "REVOKE EXECUTE ON FUNCTION company_control.$function FROM cp_native_app" </dev/null
  expect_denial
  migrate_sql -c "GRANT EXECUTE ON FUNCTION company_control.$function TO cp_native_app" </dev/null
done
migrate_sql -c 'ALTER FUNCTION company_control.manager_admits(uuid) RENAME TO manager_admits_unavailable' </dev/null
expect_denial
migrate_sql -c 'ALTER FUNCTION company_control.manager_admits_unavailable(uuid) RENAME TO manager_admits' </dev/null
check
echo 'Missing SQL and each missing EXECUTE grant failed the gate.'

stage='build release and rollback images'
"$docker" build --label "$label" --tag "$candidate_image" "$root" </dev/null > "$out/backend-build.log" 2>&1
"$docker" build --label "$label" --tag "$rollback_image" -f "$root/Dockerfile" "$rollback" </dev/null > "$out/rollback-build.log" 2>&1
stage='build pinned dashboard'
(cd "$dashboard"; NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_PAYMENTS_ENABLED=false \
  npm run build -- --webpack </dev/null) > "$out/dashboard-build.log" 2>&1

cat > "$out/api.env" <<CONFIG
DATABASE_URL=postgresql://cp_native_app:$api_password@$db:5432/cp_release
REDIS_URL=redis://$redis:6379/2
JWT_SECRET=$(openssl rand -hex 32)
REFRESH_TOKEN_SECRET=$(openssl rand -hex 32)
RATE_LIMIT_KEY_SECRET=$(openssl rand -hex 32)
CARGOPILOT_IDENTITY_SECURITY_ENABLED=true
CARGOPILOT_IDENTITY_DELIVERY_MODE=disabled
PAYMENTS_ENABLED=false
MAPBOX_DIRECTIONS_ENABLED=false
ANALYTICS_WORKER_IN_PROCESS=false
ANALYTICS_WARMUP_IN_API=false
ANALYTICS_OUTBOX_IN_API=false
INTEGRATION_OUTBOX_IN_API=false
SUPPORT_SLA_MONITOR_ENABLED=false
CONFIG
wait_http() {
  local url=$1
  for _ in {1..80}; do if curl -fsS --noproxy '*' "$url" >/dev/null 2>&1; then return; fi; sleep 0.25; done
  return 1
}
start_api() {
  local image=$1
  shift
  "$docker" run -d --name "$api" --network "$run" --label "$label" \
    --env-file "$out/api.env" -p 127.0.0.1::4000 "$@" "$image" </dev/null >/dev/null
  export CP_RELEASE_API="http://127.0.0.1:$(mapped_port "$api" 4000)"
  if ! wait_http "$CP_RELEASE_API/api/health"; then
    "$docker" logs "$api" </dev/null > "$out/api-start.log" 2>&1 || true
    return 1
  fi
}
stage='API startup and dashboard sign-in'
if "$docker" run --rm --label "$label" --env-file "$out/api.env" --network "$run"   -e RUN_PRISMA_MIGRATIONS=true "$candidate_image" </dev/null > "$out/legacy-option.log" 2>&1; then
  echo 'The API accepted the obsolete startup migration switch' >&2
  exit 1
fi
grep -q 'Run migrations separately' "$out/legacy-option.log"
start_api "$candidate_image"
test "$(ledger)" = "$before"
node scripts/release/business-smoke.cjs
deny_without_admission() {
  migrate_sql -c 'REVOKE EXECUTE ON FUNCTION company_control.manager_admits(uuid) FROM cp_native_app' </dev/null
  node scripts/release/business-smoke.cjs deny
  migrate_sql -c 'GRANT EXECUTE ON FUNCTION company_control.manager_admits(uuid) TO cp_native_app' </dev/null
}
deny_without_admission

web_port=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')
export WEB_SESSION_ORIGIN="http://localhost:$web_port"
export WEB_BACKEND_URL="$CP_RELEASE_API"
export WEB_SESSION_REDIS_URL="redis://127.0.0.1:$redis_port/3"
(cd "$dashboard"; exec node node_modules/next/dist/bin/next start -H 127.0.0.1 -p "$web_port") \
  </dev/null > "$out/dashboard-start.log" 2>&1 &
web_pid=$!
wait_http "http://127.0.0.1:$web_port/login"
node scripts/release/business-smoke.cjs dashboard

stage='rollback startup on the migrated schema'
"$docker" logs "$api" </dev/null > "$out/api-candidate.log" 2>&1
"$docker" rm -fv "$api" </dev/null >/dev/null
# The pinned prior candidate still has its legacy migration switch.
start_api "$rollback_image" -e RUN_PRISMA_MIGRATIONS=false
node scripts/release/business-smoke.cjs
deny_without_admission
test "$(ledger)" = "$before"
check
echo 'Both API starts used the restricted connection and left the migration ledger unchanged.'
