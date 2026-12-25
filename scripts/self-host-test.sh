#!/usr/bin/env bash
# scripts/self-host-test.sh
#
# End-to-end test of the provider-agnostic self-hosting kit (deploy/self-host/): a clean install,
# an update, a failed update, rollback, backup/restore — all on this machine's Docker, in a
# throwaway Compose project with its own volumes. No cloud, no registry account, no real
# database: everything it creates is removed on exit. It exercises the real `sails-node` script.
#
# Versions (all built from this checkout):
#   t1  the current build;
#   t2  t1 + an additive migration                         (a good update);
#   t3  t2 + a migration whose SQL is invalid              (a failing update);
#   t4  t2 whose migration job never finishes              (an UNKNOWN migration result).
#
# Proven (each failing step stops the script, prints the logs, exits non-zero):
#   clean install; data persists across updates; an update is idempotent; a failed migration
#   leaves the previous server running and unchanged; a migration with an unknown result (timeout)
#   does the same; a server started by hand on an unmigrated database refuses to boot; rollback
#   works against a database that is ahead; backup + restore into an empty database; secrets
#   never reach the logs; only the loopback port is published; containers run non-root.
#
# Usage: bash scripts/self-host-test.sh          (from the repo root; needs Docker + Compose)

set -euo pipefail
cd "$(dirname "$0")/.."

RUN="sailssh$$"
export COMPOSE_PROJECT_NAME="$RUN"
export SAILS_PORT="${SAILS_TEST_PORT:-$((20000 + RANDOM % 20000))}"
export COMPOSE_PROFILES=evidence-store
# Inside the repo (not /tmp): a Windows-hosted Docker client cannot see a WSL /tmp. Removed on exit.
WORK="$(mktemp -d "$PWD/.self-host-test.XXXXXX")"
export SAILS_NODE_HOME="$WORK/home"
NODE_CMD="deploy/self-host/sails-node"
# SAILS_IMAGE_FLAVOR=distroless runs the same test against the CANDIDATE distroless images (no shell, uid 65532, /nodejs/bin/node).
export SAILS_IMAGE_FLAVOR="${SAILS_IMAGE_FLAVOR:-debian}"
if [ "$SAILS_IMAGE_FLAVOR" = distroless ]; then NODE=/nodejs/bin/node; OWNER=65532:65532; else NODE=node; OWNER=node:node; fi
LOGS="$WORK/logs"; mkdir -p "$LOGS"
PG="${RUN}-postgres-1"
SERVER="${RUN}-server-1"
STEP="starting"
N=0

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo; echo "::group::FAILED during: ${STEP} (exit ${status})"
    tail -n 120 "$LOGS"/*.log 2>/dev/null || true
    docker logs "$SERVER" 2>&1 | tail -n 30 || true
    echo "::endgroup::"
  fi
  docker rm -f "${RUN}-migrate-job" >/dev/null 2>&1 || true
  docker compose -p "$RUN" down -v --remove-orphans >/dev/null 2>&1 || true
  docker rm -f "${RUN}-caddy-1" >/dev/null 2>&1 || true
  for t in t1 t2 t3 t4 t6 t7; do docker rmi -f "sails-server:$RUN-$t" "sails-migrate:$RUN-$t" "sails-web:$RUN-$t" >/dev/null 2>&1 || true; done
  docker rmi -f "sails-build-pruned:$RUN-t1" "sails-build-migdeps:$RUN-t1" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
step() { STEP="$*"; echo; echo "=== $*"; }
pass() { echo "PASS  $*"; }
rel() { echo "${1#"$PWD"/}"; }
sql() { docker exec "$PG" psql -h 127.0.0.1 -U sails -d sails -Atc "$1"; }
running_image() { docker inspect -f '{{.Config.Image}}' "$SERVER" 2>/dev/null || echo none; }
server_ready() { docker exec "$SERVER" "$NODE" -e "require('http').get('http://127.0.0.1:3000/health/ready',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" >/dev/null 2>&1; }
# A copy of the kit whose TLS proxy publishes free host ports instead of 80/443, which a shared CI runner may
# already hold. Only the copy is changed (the checkout is not edited); sails-node finds its compose file next to itself.
tls_kit() {
  [ -n "${TLS_KIT:-}" ] && return 0
  free_port() { node -e "const s=require('net').createServer();s.listen(0,'0.0.0.0',()=>{console.log(s.address().port);s.close()})"; }
  HTTP_PORT="$(free_port)"; HTTPS_PORT="$(free_port)"
  while [ "$HTTPS_PORT" = "$HTTP_PORT" ]; do HTTPS_PORT="$(free_port)"; done
  TLS_KIT="$WORK/kit-tls"; cp -r deploy/self-host "$TLS_KIT"
  sed -i "s/ports: \[\"80:80\", \"443:443\"\]/ports: [\"$HTTP_PORT:80\", \"$HTTPS_PORT:443\"]/" "$TLS_KIT/compose.yml"
  grep -q "ports: \[\"$HTTP_PORT:80\", \"$HTTPS_PORT:443\"\]" "$TLS_KIT/compose.yml" || fail "could not remap the proxy ports in the test copy of the kit"
}
tls_listeners() { echo "--- host listeners on $HTTP_PORT/$HTTPS_PORT:"; (ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null) | grep -E ":($HTTP_PORT|$HTTPS_PORT)\b" || echo "(none listed)"; }
host_path() { if command -v wslpath >/dev/null 2>&1 && [ "$(docker version -f '{{.Client.Os}}' 2>/dev/null)" = windows ]; then wslpath -m "$1"; else echo "$1"; fi; }

# node_cmd <name> <expect: 0|nonzero> args...   -> $LOGS/<n>-<name>.log, sets STATUS
node_cmd() {
  local name="$1" expect="$2"; shift 2; N=$((N + 1)); STATUS=0
  bash "$NODE_CMD" "$@" >"$LOGS/$N-$name.log" 2>&1 || STATUS=$?
  case "$expect" in
    0) [ "$STATUS" -eq 0 ] || fail "$name: expected exit 0, got $STATUS" ;;
    nonzero) [ "$STATUS" -ne 0 ] || fail "$name: expected a failure exit, got 0" ;;
  esac
}

derived_images() { # <tag> <from-tag> <migrations-dir or ""> <migrate-entrypoint-override or "">
  local tag="$1" from="$2" mig="$3" entry="$4" ctx="$WORK/ctx-$1"
  mkdir -p "$ctx/migrations"
  [ -z "$mig" ] || cp -r "$mig"/. "$ctx/migrations/"
  printf 'FROM sails-server:%s-%s\nCOPY --chown=%s migrations/ /app/prisma/migrations/\n' "$RUN" "$from" "$OWNER" >"$ctx/Dockerfile.server"
  printf 'FROM sails-migrate:%s-%s\nCOPY --chown=%s migrations/ /app/prisma/migrations/\n%s\n' "$RUN" "$from" "$OWNER" "$entry" >"$ctx/Dockerfile.migrate"
  docker build -q -t "sails-server:$RUN-$tag" -f "$(rel "$ctx")/Dockerfile.server" "$(rel "$ctx")" >/dev/null
  docker build -q -t "sails-migrate:$RUN-$tag" -f "$(rel "$ctx")/Dockerfile.migrate" "$(rel "$ctx")" >/dev/null
}

# SAILS_SELF_HOST_TEST_TAG=<tag>: use images already built, so the images tested are the ones the job audits and scans.
if [ -n "${SAILS_SELF_HOST_TEST_TAG:-}" ]; then
  step "Use sails-server:$SAILS_SELF_HOST_TEST_TAG and sails-migrate:$SAILS_SELF_HOST_TEST_TAG as the base version t1"
  docker tag "sails-server:$SAILS_SELF_HOST_TEST_TAG" "sails-server:$RUN-t1"
  docker tag "sails-migrate:$SAILS_SELF_HOST_TEST_TAG" "sails-migrate:$RUN-t1"
  docker tag "sails-web:$SAILS_SELF_HOST_TEST_TAG" "sails-web:$RUN-t1"
  pass "reusing the images already built"
else
  step "Build the base version t1 with sails-node build (the images an operator builds from source)"
  node_cmd build-t1 0 build "$RUN-t1"
  pass "images built from the checkout"
fi

step "Derive t2 (additive migration), t3 (invalid SQL), t4 (migration job never finishes)"
mkdir -p "$WORK/m2/99990101000001_selfhost_marker" "$WORK/m3/99990101000002_selfhost_broken"
# A VIEW, not a table: with the role-segregated grants (scripts/db/runtime-grants.sql, on main) every new public TABLE must be classified before the grant step succeeds, and this
# fixture only needs an additive, observable schema object to prove that update applies a newer version's migration.
echo 'CREATE VIEW selfhost_v2_marker AS SELECT 1 AS id;' >"$WORK/m2/99990101000001_selfhost_marker/migration.sql"
echo 'SELECT * FROM a_table_that_does_not_exist;' >"$WORK/m3/99990101000002_selfhost_broken/migration.sql"
derived_images t2 t1 "$WORK/m2" ""
derived_images t3 t2 "$WORK/m3" ""
if [ "$SAILS_IMAGE_FLAVOR" = distroless ]; then SLEEPER='ENTRYPOINT ["/nodejs/bin/node", "-e", "setTimeout(function () {}, 3600000)"]'; else SLEEPER='ENTRYPOINT ["sleep", "3600"]'; fi
derived_images t4 t2 "" "$SLEEPER"
pass "t2, t3, t4 derived from t1"

step "init: data directory and secrets"
node_cmd init 0 init
node_cmd init-again nonzero init
# DEP-022 work B: one credential per duty. The server file names the runtime role, the migration file the migrator, and only admin.env names the administrator.
grep -q '^DATABASE_URL=postgresql://sails_runtime:' "$SAILS_NODE_HOME/secrets/db.env" || fail "db.env is not the sails_runtime credential"
grep -q '^MIGRATION_DATABASE_URL=postgresql://sails_migrator:' "$SAILS_NODE_HOME/secrets/migrate.env" || fail "migrate.env is not the sails_migrator credential"
grep -q '^ADMIN_DATABASE_URL=postgresql://sails:' "$SAILS_NODE_HOME/secrets/admin.env" || fail "admin.env is missing"
! grep -q 'postgresql://sails:' "$SAILS_NODE_HOME/secrets/db.env" "$SAILS_NODE_HOME/secrets/migrate.env" || fail "the administrator credential leaked into db.env or migrate.env"
# File modes can only be asserted on a filesystem that stores them (not NTFS reached through WSL).
touch "$WORK/mode-probe"; chmod 640 "$WORK/mode-probe"
if [ "$(stat -c %a "$WORK/mode-probe")" = "640" ]; then
  for f in db.env migrate.env admin.env; do [ "$(stat -c %a "$SAILS_NODE_HOME/secrets/$f")" = "600" ] || fail "$f is not mode 600"; done
  [ "$(stat -c %a "$SAILS_NODE_HOME/secrets")" = "700" ] || fail "secrets/ is not mode 700"
  pass "secrets created 0600/0700; a second init refuses to overwrite them"
else
  pass "a second init refuses to overwrite the secrets (SKIPPED: file modes — this filesystem does not store POSIX modes, so 0600/0700 was NOT verified here)"
fi
PGPASS="$(cat "$SAILS_NODE_HOME/secrets/postgres_password")"
S3PASS="$(sed -n 's/^EVIDENCE_S3_SECRET_ACCESS_KEY=//p' "$SAILS_NODE_HOME/secrets/server.env" | tail -n1)"
[ -n "$PGPASS" ] && [ -n "$S3PASS" ] || fail "generated secrets are empty"

# The example is regtest, so the server needs a ruling PUBLIC key (src/config). RFC 8032 test vector 1: published, used here only.
echo "ARBITER_RULING_PUBLIC_KEY=d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a" >>"$SAILS_NODE_HOME/secrets/server.env"

step "Clean install: update t1"
node_cmd update-t1 0 update "$RUN-t1"
[ "$(running_image)" = "sails-server:$RUN-t1" ] || fail "the running server is $(running_image)"
server_ready || fail "t1 is not ready"
# A schema of its own, not public: with the role-segregated grants (scripts/db/runtime-grants.sql, on main) every public TABLE must be classified before the grant step succeeds; this is test data that must
# survive update/rollback and come back from a restore (pg_dump covers every schema), and the privilege matrix only governs public.
sql "create schema selfhost_fixture; create table selfhost_fixture.install_sentinel(id int); insert into selfhost_fixture.install_sentinel values (42)" >/dev/null
[ "$(sql "select count(*) from _prisma_migrations where finished_at is not null")" -gt 30 ] || fail "the migrations were not applied"
pass "t1 installed from nothing: migrated, server ready, sentinel written"

step "The server's own evidence provider works against the bundled store (store, retrieve, delete)"
grep -q "evidence bucket ready" "$LOGS/$N-update-t1.log" || fail "update did not report the evidence bucket"
docker exec "$SERVER" "$NODE" -e "
  const { S3EvidenceProvider } = require('/app/dist/src/modules/open-proof/s3-evidence-provider.js')
  const p = new S3EvidenceProvider({ endpoint: process.env.EVIDENCE_S3_ENDPOINT, region: process.env.EVIDENCE_S3_REGION, bucket: process.env.EVIDENCE_S3_BUCKET,
    accessKeyId: process.env.EVIDENCE_S3_ACCESS_KEY_ID, secretAccessKey: process.env.EVIDENCE_S3_SECRET_ACCESS_KEY, forcePathStyle: process.env.EVIDENCE_S3_FORCE_PATH_STYLE === 'true' })
  ;(async () => {
    const h = await p.health(); if (!h.healthy) throw new Error('health: ' + h.detail)
    const bytes = Buffer.from('selfhost-evidence-' + Date.now())
    const stored = await p.store(bytes, 'image/png')
    const back = Buffer.from(await p.retrieve(stored.uri))
    if (!back.equals(bytes)) throw new Error('retrieved bytes differ')
    await p.delete(stored.uri)
    console.log('roundtrip ok')
  })().catch(e => { console.error('roundtrip FAILED:', e.message); process.exit(1) })
" >"$LOGS/evidence-roundtrip.log" 2>&1 || fail "evidence provider roundtrip failed: $(tail -n 3 "$LOGS/evidence-roundtrip.log")"
pass "S3EvidenceProvider (the production code, with its SSE header) works against the bundled store"

step "Production configuration on the t1 image: mainnet gates refuse unsafe settings, the safe set boots (placeholders only, no keys, no funds)"
# .invalid never resolves: nothing here can reach a real explorer.
RUN_ARGS=(--network "${RUN}_default" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/db.env")" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/server.env")" -e HOST=0.0.0.0 -e PORT=3000)
[ "$SAILS_IMAGE_FLAVOR" != distroless ] || RUN_ARGS+=(--read-only --tmpfs /tmp)
MAINNET=(-e MULTISIG_NETWORK=mainnet -e MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS=3 -e MULTISIG_EXPLORER_API_URL=http://esplora.invalid/api)

refuses() { # <log name> <expected text> docker-run-args...   (a later -e overrides an earlier one)
  local name="$1" text="$2" rc=0; shift 2
  timeout 60 docker run --rm --name "${RUN}-$name" "${RUN_ARGS[@]}" "$@" "sails-server:$RUN-t1" >"$LOGS/$name.log" 2>&1 || rc=$?
  docker rm -f "${RUN}-$name" >/dev/null 2>&1 || true
  [ "$rc" -ne 124 ] && [ "$rc" -ne 0 ] || fail "$name: the server must refuse to boot (exit $rc)"
  grep -q "$text" "$LOGS/$name.log" || fail "$name: refused for another reason: $(tail -n 3 "$LOGS/$name.log")"
  pass "refused: $name"
}
refuses no-confirmations "MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS is not set" -e MULTISIG_NETWORK=mainnet
refuses testnet-explorer "MULTISIG_EXPLORER_API_URL" "${MAINNET[@]}" -e MULTISIG_EXPLORER_API_URL=http://esplora.invalid/testnet/api
refuses mock-escrow "MOCK_ESCROW is not explicitly false" "${MAINNET[@]}" -e MOCK_ESCROW=true
refuses mock-settlement "MOCK_SETTLEMENT is not explicitly false" "${MAINNET[@]}" -e MOCK_SETTLEMENT=true
refuses capabilities-off "requires ENFORCE_CAPABILITIES=true" "${MAINNET[@]}" -e ENFORCE_CAPABILITIES=false
refuses server-seed "WDK_SEED_PHRASE is configured" "${MAINNET[@]}" -e WDK_SEED_PHRASE=placeholder-not-a-seed
refuses superuser-database "Refusing a privileged database connection" "${MAINNET[@]}" -e "DATABASE_URL=postgresql://sails:${PGPASS}@postgres:5432/sails"

docker run -d --name "${RUN}-mainnet-boot" "${RUN_ARGS[@]}" "${MAINNET[@]}" "sails-server:$RUN-t1" >/dev/null
UP=0
for _ in $(seq 1 45); do
  docker exec "${RUN}-mainnet-boot" "$NODE" -e "require('http').get('http://127.0.0.1:3000/health/ready',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" >/dev/null 2>&1 && { UP=1; break; }
  sleep 2
done
docker logs "${RUN}-mainnet-boot" >"$LOGS/mainnet-boot.log" 2>&1 || true
docker rm -f "${RUN}-mainnet-boot" >/dev/null
[ "$UP" -eq 1 ] || fail "the server did not become ready with the production mainnet configuration: $(tail -n 5 "$LOGS/mainnet-boot.log")"
pass "t1 boots and is ready in NODE_ENV=production with MULTISIG_NETWORK=mainnet and mocks off"

if [ "${SAILS_TEST_TLS:-}" = 1 ]; then # opt-in: the profile publishes two free ports of the host
  step "TLS profile: Caddy terminates HTTPS in front of t1 (SAILS_DOMAIN=localhost, Caddy's own CA)"
  tls_kit
  ( export COMPOSE_PROFILES=evidence-store,tls SAILS_DOMAIN=localhost SAILS_SERVER_IMAGE="sails-server:$RUN-t1" SAILS_MIGRATE_IMAGE="sails-migrate:$RUN-t1" SAILS_HOME_HOST="$(host_path "$SAILS_NODE_HOME")"
    docker compose -f "$(host_path "$TLS_KIT/compose.yml")" up -d --no-deps caddy ) >"$LOGS/tls.log" 2>&1 || { tls_listeners; fail "caddy did not start: $(tail -n 3 "$LOGS/tls.log")"; }
  CA="$WORK/caddy-root.crt"; UP=0
  for _ in $(seq 1 30); do
    if docker cp "${RUN}-caddy-1:/data/caddy/pki/authorities/local/root.crt" "$CA" >/dev/null 2>&1 \
      && curl -fsS --max-time 5 --cacert "$CA" "https://localhost:$HTTPS_PORT/health/ready" >>"$LOGS/tls.log" 2>&1; then UP=1; break; fi
    sleep 2
  done
  [ "$UP" -eq 1 ] || { docker logs "${RUN}-caddy-1" 2>&1 | tail -n 20; fail "https://localhost:$HTTPS_PORT/health/ready did not answer through Caddy"; }
  rc=0; curl -sS --max-time 5 "https://localhost:$HTTPS_PORT/health/ready" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 60 ] || fail "without Caddy's CA the certificate must be rejected (curl exit 60), got $rc"
  docker rm -f "${RUN}-caddy-1" >/dev/null
  pass "HTTPS answers through Caddy with a verified certificate chain (local CA; a public certificate is NOT exercised)"

  step "Web image: the Sails Market and the node on one HTTPS origin, with the security headers"
  web_compose() {
    ( export COMPOSE_PROFILES=evidence-store,web SAILS_DOMAIN=localhost SAILS_WEB_IMAGE="sails-web:$RUN-t1" SAILS_SERVER_IMAGE="sails-server:$RUN-t1" SAILS_MIGRATE_IMAGE="sails-migrate:$RUN-t1" SAILS_HOME_HOST="$(host_path "$SAILS_NODE_HOME")"
      docker compose -f "$(host_path "$PWD/deploy/self-host/compose.yml")" "$@" )
  }
  web_compose up -d --no-deps web >"$LOGS/web.log" 2>&1 || fail "web did not start: $(tail -n 3 "$LOGS/web.log")"
  web_get() { curl -sS --max-time 5 --cacert "$CA" -D "$WORK/headers" -o "$WORK/body" -w '%{http_code}' "https://localhost$1"; }
  rm -f "$CA"; UP=0
  for _ in $(seq 1 30); do
    docker cp "${RUN}-web-1:/data/caddy/pki/authorities/local/root.crt" "$CA" >/dev/null 2>&1 && [ "$(web_get / 2>>"$LOGS/web.log")" = 200 ] && { UP=1; break; }
    sleep 2
  done
  [ "$UP" -eq 1 ] || { docker logs "${RUN}-web-1" 2>&1 | tail -n 20; fail "https://localhost/ did not answer"; }
  grep -q '<div id="root">' "$WORK/body" || fail "/ is not the app"
  for h in strict-transport-security x-content-type-options x-frame-options referrer-policy content-security-policy; do
    grep -qi "^$h:" "$WORK/headers" || fail "missing security header $h"
  done
  CSP="$(grep -i '^content-security-policy:' "$WORK/headers" | tr -d '\r')"
  for d in "default-src 'self';" "script-src 'self';" "connect-src 'self';" "object-src 'none';" "base-uri 'none';" "frame-ancestors 'none'"; do
    case "$CSP" in *"$d"*) ;; *) fail "the Content-Security-Policy lacks \"$d\": $CSP" ;; esac
  done
  case "$CSP" in *unsafe-eval*|*http:*|*https:*|*'*'*) fail "the Content-Security-Policy allows eval or another origin: $CSP" ;; esac
  ! grep -q '<script>' "$WORK/body" || fail "the page has an inline script the Content-Security-Policy would block"
  ASSET="$(grep -o '/assets/[^"]*\.js' "$WORK/body" | head -n1)"
  [ -n "$ASSET" ] && [ "$(web_get "$ASSET")" = 200 ] && grep -qi '^content-type:.*javascript' "$WORK/headers" || fail "the app bundle is not served ($ASSET)"
  ! grep -q 'localhost:3000' "$WORK/body" || fail "the bundle still points at the development API"
  [ "$(web_get /offer/abc)" = 200 ] && grep -q '<div id="root">' "$WORK/body" || fail "a page route does not fall back to the app"
  [ "$(web_get /health/ready)" = 200 ] && grep -q '"status":"ready"' "$WORK/body" || fail "the node is not reachable through the web origin"
  web_get /metrics >/dev/null; grep -q '<div id="root">' "$WORK/body" || fail "/metrics must not be proxied to the node"
  web_compose rm -sf web >>"$LOGS/web.log" 2>&1
  pass "app, bundle, page routes and /health/ready on one HTTPS origin; security headers present; /metrics not proxied"
fi

step "Update to t2 (additive migration): data persists"
node_cmd update-t2 0 update "$RUN-t2"
[ "$(running_image)" = "sails-server:$RUN-t2" ] || fail "the running server is $(running_image)"
[ "$(sql "select id from selfhost_fixture.install_sentinel")" = "42" ] || fail "the sentinel did not survive the update"
[ "$(sql "select to_regclass('public.selfhost_v2_marker') is not null")" = "t" ] || fail "the t2 migration was not applied"
ls "$SAILS_NODE_HOME"/backups/*.dump >/dev/null 2>&1 || fail "no backup was taken before the migration"
pass "t2 running, new table present, sentinel intact, a backup was taken first"

step "Update to t2 again is a no-op and keeps the rollback target"
node_cmd update-t2-again 0 update "$RUN-t2"
grep -q '^previous='"$RUN-t1"'$' "$SAILS_NODE_HOME/state" || fail "the rollback target was overwritten"
[ "$(running_image)" = "sails-server:$RUN-t2" ] || fail "the running server changed"
pass "idempotent update; previous still $RUN-t1"

step "A failing migration (t3) blocks the update and leaves t2 serving"
node_cmd update-t3 nonzero update "$RUN-t3"
grep -q 'MIGRATION FAILED' "$LOGS/$N-update-t3.log" || fail "the failure was not reported as a migration failure"
[ "$(running_image)" = "sails-server:$RUN-t2" ] || fail "the server was replaced although the migration failed: $(running_image)"
server_ready || fail "the previous server is not ready after the failed update"
[ "$(sql "select id from selfhost_fixture.install_sentinel")" = "42" ] || fail "data changed"
grep -q '^current='"$RUN-t2"'$' "$SAILS_NODE_HOME/state" || fail "the recorded current version changed"
pass "exit ${STATUS}; t2 still running and ready; state and data unchanged"

step "A server started by hand on the failed database refuses to boot (the server's own migration gate)"
OUT="$LOGS/manual-boot.log"; MSTATUS=0
# A server that DOES boot never exits: bound the run, and treat a timeout as the failure it is.
timeout 60 docker run --rm --name "${RUN}-manual-boot" --network "${RUN}_default" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/db.env")" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/server.env")" -e HOST=0.0.0.0 "sails-server:$RUN-t3" >"$OUT" 2>&1 || MSTATUS=$?
docker rm -f "${RUN}-manual-boot" >/dev/null 2>&1 || true
[ "$MSTATUS" -ne 124 ] || fail "the t3 server booted on a database with a failed migration (it was still running after 60s)"
[ "$MSTATUS" -ne 0 ] || fail "the t3 server booted on a database with a failed migration"
grep -q 'not verifiably migrated' "$OUT" || fail "the refusal is not the migration gate: $(tail -n 3 "$OUT")"
pass "t3 refuses to boot: exit ${MSTATUS}, 'not verifiably migrated'"

step "A migration edited AFTER it was applied makes the server refuse to boot (checksum gate)"
# t5 = the t2 server whose first migration.sql differs from what the database applied. Prisma itself does not
# notice (neither migrate status nor migrate deploy re-checks checksums), so the server gate is the only line.
mkdir -p "$WORK/ctx-t5"
# Shell-free (works on both flavors): copy the migrations out of t2, append a line to the first one, copy it back over.
T5C="${RUN}-t5-src"; docker create --name "$T5C" "sails-server:$RUN-t2" >/dev/null
docker cp "$T5C:/app/prisma/migrations" "$(rel "$WORK")/ctx-t5/mig" >/dev/null; docker rm -f "$T5C" >/dev/null
FIRST="$(ls "$WORK/ctx-t5/mig" | grep -v migration_lock | head -n 1)"
echo "-- edited after apply" >>"$WORK/ctx-t5/mig/$FIRST/migration.sql"
printf 'FROM sails-server:%s-t2\nCOPY --chown=%s mig/%s/migration.sql /app/prisma/migrations/%s/migration.sql\n' "$RUN" "$OWNER" "$FIRST" "$FIRST" >"$WORK/ctx-t5/Dockerfile"
docker build -q -t "sails-server:$RUN-t5" -f "$(rel "$WORK")/ctx-t5/Dockerfile" "$(rel "$WORK")/ctx-t5" >/dev/null
OUT5="$LOGS/edited-migration-boot.log"; S5=0
timeout 60 docker run --rm --name "${RUN}-edited-boot" --network "${RUN}_default" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/db.env")" --env-file "$(host_path "$SAILS_NODE_HOME/secrets/server.env")" -e HOST=0.0.0.0 "sails-server:$RUN-t5" >"$OUT5" 2>&1 || S5=$?
docker rm -f "${RUN}-edited-boot" >/dev/null 2>&1 || true
[ "$S5" -ne 124 ] || fail "the server booted on a database whose applied migration was edited (still running after 60s)"
[ "$S5" -ne 0 ] || fail "the server booted on a database whose applied migration was edited"
grep -q 'checksum mismatch' "$OUT5" || fail "the refusal is not the checksum gate: $(tail -n 3 "$OUT5")"
docker rmi -f "sails-server:$RUN-t5" >/dev/null 2>&1 || true
pass "edited migration: exit ${S5}, 'checksum mismatch'"
step "An UNKNOWN migration result (the job never finishes) blocks the update"
SAILS_MIGRATE_TIMEOUT=10 node_cmd update-t4 nonzero update "$RUN-t4"
grep -q 'UNKNOWN' "$LOGS/$N-update-t4.log" || fail "the timeout was not reported as an unknown result"
[ "$(running_image)" = "sails-server:$RUN-t2" ] || fail "the server was replaced on an unknown migration result"
[ -z "$(docker ps -q --filter "name=${RUN}-migrate-job")" ] || fail "the timed-out migration job is still running"
pass "t2 untouched; the stuck job was removed"

step "Rollback to the previous server while the schema is ahead"
node_cmd rollback 0 rollback
[ "$(running_image)" = "sails-server:$RUN-t1" ] || fail "rollback did not start t1: $(running_image)"
server_ready || fail "t1 is not ready on the t2 schema"
[ "$(sql "select id from selfhost_fixture.install_sentinel")" = "42" ] || fail "data changed during rollback"
pass "t1 serves on a t2-migrated database (migrations are backward compatible)"

step "After a failed migration Prisma blocks every further update until it is resolved (P3009), then recovery works"
node_cmd update-t2-blocked nonzero update "$RUN-t2"
grep -q "P3009" "$LOGS/$N-update-t2-blocked.log" || fail "the block is not the expected P3009 refusal"
[ "$(running_image)" = "sails-server:$RUN-t1" ] || fail "the server changed while the update was blocked"
pass "update blocked (fail closed) while the failed migration is unresolved; t1 untouched"
node_cmd resolve 0 resolve-rolled-back 99990101000002_selfhost_broken
node_cmd update-t2-final 0 update "$RUN-t2"
[ "$(running_image)" = "sails-server:$RUN-t2" ] || fail "could not return to t2 after resolving"
pass "resolved as documented; update to t2 succeeds"

step "Backup and restore into an EMPTY database"
node_cmd backup 0 backup
BACKUP="$(ls -t "$SAILS_NODE_HOME"/backups/*.dump | head -n1)"
node_cmd restore-nonempty nonzero restore "$BACKUP"
docker rm -f "$SERVER" >/dev/null
# An EMPTY database: no table in any schema (sails_meta, the kit's own privilege classification, may stay: the restore skips it and the grant step rebuilds it).
sql "drop schema public cascade; create schema public; drop schema selfhost_fixture cascade" >/dev/null
node_cmd restore 0 restore "$BACKUP"
[ "$(sql "select id from selfhost_fixture.install_sentinel")" = "42" ] || fail "the sentinel was not restored"
pass "restore refuses a non-empty database, restores an empty one, and the migrations verify"
node_cmd update-after-restore 0 update "$RUN-t2"
server_ready || fail "the server is not ready after the restore"
pass "update after restore: server ready"

kit_compose() { # docker compose against the kit file, with the variables sails-node would set
  ( export SAILS_SERVER_IMAGE="sails-server:$RUN-t2" SAILS_MIGRATE_IMAGE="sails-migrate:$RUN-t2" SAILS_HOME_HOST="$(host_path "$SAILS_NODE_HOME")"
    export WSLENV="${WSLENV:+$WSLENV:}SAILS_SERVER_IMAGE:SAILS_MIGRATE_IMAGE:SAILS_HOME_HOST:COMPOSE_PROFILES:COMPOSE_PROJECT_NAME:SAILS_PORT"
    local files=(-f "$(host_path "$PWD/deploy/self-host/compose.yml")")
    [ "$SAILS_IMAGE_FLAVOR" != distroless ] || files+=(-f "$(host_path "$PWD/deploy/self-host/compose.distroless.yml")")
    docker compose "${files[@]}" "$@" )
}
evidence_js() { # store | retrieve <uri>  ->  "<uri> <sha256>"  |  "<sha256>"   (the production S3EvidenceProvider)
  docker exec -e MODE="$1" -e URI="${2:-}" "$SERVER" "$NODE" -e '
    const { createHash } = require("crypto")
    const { S3EvidenceProvider } = require("/app/dist/src/modules/open-proof/s3-evidence-provider.js")
    const p = new S3EvidenceProvider({ endpoint: process.env.EVIDENCE_S3_ENDPOINT, region: process.env.EVIDENCE_S3_REGION, bucket: process.env.EVIDENCE_S3_BUCKET,
      accessKeyId: process.env.EVIDENCE_S3_ACCESS_KEY_ID, secretAccessKey: process.env.EVIDENCE_S3_SECRET_ACCESS_KEY, forcePathStyle: process.env.EVIDENCE_S3_FORCE_PATH_STYLE === "true" })
    ;(async () => {
      if (process.env.MODE === "store") {
        const s = await p.store(Buffer.from("selfhost-evidence-recovery-" + Date.now()), "image/png")
        console.log(s.uri, s.sha256)
      } else {
        console.log(createHash("sha256").update(Buffer.from(await p.retrieve(process.env.URI))).digest("hex"))
      }
    })().catch(e => { console.error("evidence error:", e.message); process.exit(1) })'
}
# Bounded wait for a store that was just (re)started: up to 30 s, polling every 2 s.
evidence_readable() { # <uri> <expected sha>
  local i
  for i in $(seq 1 15); do
    [ "$(evidence_js retrieve "$1" 2>/dev/null || true)" = "$2" ] && return 0
    sleep 2
  done
  return 1
}

step "Evidence recovery: stored objects, the SSE key and read-back (bundled store)"
read -r EV_URI EV_SHA < <(evidence_js store)
evidence_readable "$EV_URI" "$EV_SHA" || fail "cannot read the stored object before the backup"
node_cmd backup-evidence 0 backup-evidence
EV_BACKUP="$(ls -t "$SAILS_NODE_HOME"/backups/evidence-*.tar.gz | head -n1)"
[ -s "$EV_BACKUP" ] || fail "no evidence backup was written"
kit_compose rm -sf seaweedfs >/dev/null 2>&1
docker volume rm "${RUN}_seaweedfs-data" >/dev/null || fail "cannot remove the evidence volume"
docker volume inspect "${RUN}_seaweedfs-data" >/dev/null 2>&1 && fail "the evidence volume still exists"
node_cmd restore-evidence 0 restore-evidence "$EV_BACKUP"
evidence_readable "$EV_URI" "$EV_SHA" || fail "the restored store does not return the original bytes"
pass "the store was wiped (container and volume removed), restored from the backup, and the object reads back byte-for-byte"
cp "$SAILS_NODE_HOME/secrets/seaweedfs.env" "$WORK/seaweedfs.env.good"
printf 'WEED_S3_SSE_KEK=%s\n' "$(printf '%064d' 7)" >"$SAILS_NODE_HOME/secrets/seaweedfs.env"
kit_compose up -d --force-recreate seaweedfs >/dev/null 2>&1 || fail "cannot restart the store with the wrong key"
# The negative check only means something if the store is up and writing: a write under the new key must succeed.
up=0; for i in $(seq 1 15); do evidence_js store >/dev/null 2>&1 && { up=1; break; }; sleep 2; done
[ "$up" -eq 1 ] || fail "the store never accepted a write after the restart with the wrong key"
[ "$(evidence_js retrieve "$EV_URI" 2>/dev/null || true)" != "$EV_SHA" ] || fail "the object was readable with a DIFFERENT SSE key: the key does not protect the stored objects"
cp "$WORK/seaweedfs.env.good" "$SAILS_NODE_HOME/secrets/seaweedfs.env"
kit_compose up -d --force-recreate seaweedfs >/dev/null 2>&1 || fail "cannot restart the store with the right key"
evidence_readable "$EV_URI" "$EV_SHA" || fail "the object is not readable again with the preserved key"
pass "with a different SSE key the restored object is NOT readable; with the preserved key it is: the backup is only a recovery together with secrets/seaweedfs.env"
step "Security properties"
if grep -rqF -e "$PGPASS" -e "$S3PASS" "$LOGS"/*.log; then fail "a secret appears in a log: $(grep -rlF -e "$PGPASS" -e "$S3PASS" "$LOGS"/*.log | xargs -n1 basename | tr '\n' ' ')"; fi
pass "neither the database nor the evidence-store secret appears in any of $(ls "$LOGS"/*.log | wc -l | tr -d ' ') logs"
PUBLISHED="$(docker port "$SERVER")"
echo "$PUBLISHED" | grep -q '127.0.0.1' || fail "the server port is not bound to loopback: $PUBLISHED"
echo "$PUBLISHED" | grep -qE '0\.0\.0\.0|:::' && fail "the server port is exposed beyond loopback: $PUBLISHED"
for c in postgres redis seaweedfs; do [ -z "$(docker port "${RUN}-$c-1")" ] || fail "$c publishes a port"; done
pass "only 127.0.0.1:${SAILS_PORT} is published; postgres, redis and seaweedfs publish nothing"
[ "$(docker exec "$SERVER" "$NODE" -p "process.getuid()")" != "0" ] || fail "the server runs as root"
pass "the server runs as non-root"
! docker image inspect "sails-server:$RUN-t2" "sails-migrate:$RUN-t2" --format '{{json .Config.Env}}{{json .Config.Cmd}}' | grep -qF -e "$PGPASS" -e "$S3PASS" || fail "a secret is baked into an image"
pass "no secret is baked into the images"
step "The kit's compose file keeps the migration gate where it now lives (the jobs profile, the update order and the server's own refusal)"
# DEP-022 work B (K1): the bootstrap and migrate jobs are one-shot services in the compose profile "jobs" (so a plain `compose up` never starts a container that reads the administrator
# credential) and the server no longer declares depends_on a job: `sails-node update` runs the jobs, waits for them, and only then starts the server (scripts/self-host-update-order-test.sh
# proves the order), and a server started by hand on an unmigrated database refuses to boot (proved earlier in this script). Render with the jobs profile so the services exist.
COMPOSE_PROFILES=jobs kit_compose config --format json >"$WORK/compose.json" 2>/dev/null || fail "cannot render the kit compose file"
docker run --rm -i --entrypoint "$NODE" "sails-server:$RUN-t2" -e '
  const c = JSON.parse(require("fs").readFileSync(0, "utf8")).services
  for (const job of ["migrate", "bootstrap"]) {
    if (!c[job]) { console.error("service", job, "is missing"); process.exit(1) }
    if (JSON.stringify(c[job].profiles) !== JSON.stringify(["jobs"])) { console.error(job, "profiles =", JSON.stringify(c[job].profiles)); process.exit(1) }
    if (c[job].restart !== "no") { console.error(job, "restart =", c[job].restart); process.exit(1) }
  }
  const deps = Object.keys(c.server.depends_on || {})
  if (deps.some((d) => d === "migrate" || d === "bootstrap")) { console.error("server depends on a job:", deps.join(",")); process.exit(1) }
  // A mounted secret FILE is unreadable by the unprivileged user of the store when it is 0600 (CI: permission denied, S3 gateway dead).
  if (c.seaweedfs && c.seaweedfs.secrets) { console.error("seaweedfs mounts a secret file:", JSON.stringify(c.seaweedfs.secrets)); process.exit(1) }
' <"$WORK/compose.json" || fail "the kit compose file no longer keeps the jobs profile / the server free of job dependencies"
pass "bootstrap and migrate are one-shot services in the jobs profile and the server depends on neither; the store mounts no secret file"
( export COMPOSE_PROFILES=evidence-store,tls SAILS_DOMAIN=node.example.org SAILS_SERVER_IMAGE=x SAILS_MIGRATE_IMAGE=y SAILS_HOME_HOST="$(host_path "$SAILS_NODE_HOME")"
  export WSLENV="${WSLENV:+$WSLENV:}COMPOSE_PROFILES:SAILS_DOMAIN:SAILS_SERVER_IMAGE:SAILS_MIGRATE_IMAGE:SAILS_HOME_HOST"
  docker compose -f "$(host_path "$PWD/deploy/self-host/compose.yml")" config -q ) >/dev/null 2>&1 || fail "the tls profile does not render"
pass "the optional tls profile renders (syntax only: a real certificate needs public DNS and is NOT exercised here)"

step "Process contract of the running server: HEALTHCHECK, user, root filesystem, clean SIGTERM"
H=""; for _ in $(seq 1 40); do H="$(docker inspect -f '{{.State.Health.Status}}' "$SERVER")"; [ "$H" = healthy ] && break; sleep 3; done
[ "$H" = healthy ] || fail "the server's HEALTHCHECK is '$H', not healthy"
if [ "$SAILS_IMAGE_FLAVOR" = distroless ]; then
  [ "$(docker exec "$SERVER" "$NODE" -p "process.getuid()")" = "65532" ] || fail "the distroless server does not run as uid 65532"
  [ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$SERVER")" = "true" ] || fail "the distroless server does not run with a read-only root filesystem"
  if docker run --rm --entrypoint sh "sails-server:$RUN-t2" -c true >/dev/null 2>&1; then fail "the distroless server image contains a shell"; fi
  pass "healthy; uid 65532; read-only root filesystem (and the server became ready on it); no shell in the image"
else
  pass "healthy (the Debian image runs on a writable root filesystem; read-only is asserted only for the distroless candidate)"
fi
T0="$(date +%s)"; docker stop -t 20 "$SERVER" >/dev/null; T1="$(date +%s)"
CODE="$(docker inspect -f '{{.State.ExitCode}}' "$SERVER")"
[ "$CODE" = "0" ] || fail "SIGTERM did not end the server cleanly (exit code $CODE)"
[ $((T1 - T0)) -lt 15 ] || fail "SIGTERM took $((T1 - T0))s: the server was killed after the grace period, not stopped by it"
pass "docker stop (SIGTERM): exit code 0 in $((T1 - T0))s"

step "TLS profile: update starts the proxy and the proxy reaches the server (localhost certificate, NOT a public one)"
tls_kit; KIT_CMD="$NODE_CMD"; NODE_CMD="$TLS_KIT/sails-node"
export COMPOSE_PROFILES=evidence-store,tls SAILS_DOMAIN=localhost
node_cmd update-tls any update "$RUN-t2"
[ "$STATUS" -eq 0 ] || { tls_listeners; fail "update-tls: expected exit 0, got $STATUS: $(tail -n 3 "$LOGS/$N-update-tls.log")"; }
[ "$(docker inspect -f '{{.State.Running}}' "${RUN}-caddy-1" 2>/dev/null || true)" = true ] || fail "update did not start the proxy"
curl -kfsS --retry 15 --retry-delay 2 --retry-all-errors "https://localhost:$HTTPS_PORT/health/ready" >/dev/null || fail "the proxy does not reach the server"
docker rm -f "${RUN}-caddy-1" >/dev/null
export COMPOSE_PROFILES=evidence-store; unset SAILS_DOMAIN; NODE_CMD="$KIT_CMD"
pass "update started the proxy; https://localhost:$HTTPS_PORT/health/ready answers through it"

step "A failed update that applied a contract migration: previous server stays stopped; the retry keeps the first snapshot; rollback is refused"
#   t6  t2 + a contract migration + an invalid one (fails half way);   t7  t2 + only the contract migration (the retry).
CONTRACT=99990101000003_selfhost_contract; BROKEN=99990101000004_selfhost_broken_after
mkdir -p "$WORK/m6/$CONTRACT" "$WORK/m6/$BROKEN" "$WORK/m7/$CONTRACT"
echo 'CREATE VIEW selfhost_contract_marker AS SELECT 1 AS id;' | tee "$WORK/m6/$CONTRACT/migration.sql" >"$WORK/m7/$CONTRACT/migration.sql"
echo 'SELECT * FROM a_table_that_does_not_exist;' >"$WORK/m6/$BROKEN/migration.sql"
derived_images t6 t2 "$WORK/m6" ""
derived_images t7 t2 "$WORK/m7" ""
# The same kit, byte for byte, in a copy whose contract list also names the fixture (the checkout is not edited).
cp -r deploy/self-host "$WORK/kit"; echo "$CONTRACT" >>"$WORK/kit/contract-migrations.list"; NODE_CMD="$WORK/kit/sails-node"
node_cmd update-t6 nonzero update "$RUN-t6"
grep -q 'is NOT started' "$LOGS/$N-update-t6.log" || fail "the previous server was not held back"
[ "$(docker inspect -f '{{.State.Running}}' "$SERVER")" = false ] || fail "a server is running on a contracted schema"
[ "$(sql "select to_regclass('public.selfhost_contract_marker') is not null")" = "t" ] || fail "the contract migration was not applied: nothing was proved"
node_cmd resolve-broken 0 resolve-rolled-back "$BROKEN"
node_cmd update-t7 0 update "$RUN-t7"
! grep -q "$CONTRACT" "$SAILS_NODE_HOME/applied-before" || fail "the retry replaced the snapshot taken before the failed update"
node_cmd rollback-contract nonzero rollback
grep -q "CONTRACT the schema are applied: .*$CONTRACT" "$LOGS/$N-rollback-contract.log" || fail "the rollback was not refused for the contract migration"
[ "$(running_image)" = "sails-server:$RUN-t7" ] && server_ready || fail "the refused rollback disturbed the running server"
pass "held back after the failed update; the retry kept the first snapshot; rollback to t2 refused, t7 still serving"

echo
echo "PASS: clean install, update, failed update, unknown result, rollback, backup/restore and the security properties of the self-hosting kit."
