#!/usr/bin/env bash
# scripts/self-host-rollback-test.sh — DEP-022 work B (K5): rollback by EFFECTIVE state. A recording `docker` shim stands in for Docker, so what is
# asserted is which commands run, in which order, and which files change. No Docker needed.
#   previous version ran as sails_runtime ("new"): restarted on db.env unless a migration of contract-migrations.list is applied, or the
#       applied state cannot be read (fail-closed);
#   previous version ran as the administrator ("legacy"): never restarted on the upgraded database; inside the failed update the backup of
#       THAT update is restored and db.env goes back to the legacy credential; the manual `rollback` is a STOP.
#
# Usage: bash scripts/self-host-rollback-test.sh        (from the repo root)
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }
H="$WORK/home"; S="$H/secrets"; LOG="$WORK/calls.log"
mkdir -p "$WORK/bin"
cat >"$WORK/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "${SAILS_SERVER_IMAGE:-} | $*" >>"$CALL_LOG"
case "$*" in
  *"ps -q --status running server"*) echo abc123 ;;
  *rolsuper*) echo t ;;
  *to_regclass*) [ "${HAS_DB:-1}" = 1 ] && echo public._prisma_migrations ;;
  *pg_dump*) echo PGDMP-complete ;;
  *"from _prisma_migrations"*) [ "${APPLIED:-}" = unreadable ] && exit 1; printf '%s' "${APPLIED:-20260921121000_event_projection_claims}" | tr ',' '\n' ;;
  *"exec -T server"*) [ "${READY_FAIL_IMAGE:-}" != "$SAILS_SERVER_IMAGE" ] || exit 1 ;;
esac
exit 0
SH
chmod +x "$WORK/bin/docker"

LEGACY="DATABASE_URL=postgresql://sails:legacypw@postgres:5432/sails"
RUNTIME="DATABASE_URL=postgresql://sails_runtime:r@postgres:5432/sails"
setup() { # creds(new|legacy) state-lines...
  rm -rf "$H"; mkdir -p "$S" "$H/backups"
  echo "A=1" >"$S/server.env"
  if [ "$1" = legacy ]; then
    echo "$LEGACY" >"$S/db.env"
  else
    echo "$RUNTIME" >"$S/db.env"; echo "A=1" >"$S/admin.env"
    echo "MIGRATION_DATABASE_URL=postgresql://sails_migrator:m@postgres:5432/sails" >"$S/migrate.env"
  fi
  shift; printf '%s\n' "$@" >"$H/state"; : >"$LOG"
}
sh_env() { PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" SAILS_NODE_HOME="$H" SAILS_READY_TIMEOUT=2 SAILS_MIGRATE_TIMEOUT=30 "$@"; }
update() { ( sh_env bash deploy/self-host/sails-node update new2 ) >"$WORK/out" 2>&1; }
manual_rollback() { ( sh_env bash deploy/self-host/sails-node rollback ) >"$WORK/out" 2>&1; }
line_of() { grep -n -m1 -e "$1" "$LOG" | cut -d: -f1 || true; }
last_line_of() { grep -n -e "$1" "$LOG" | tail -1 | cut -d: -f1 || true; }
state_val() { sed -n "s/^$1=//p" "$H/state" | tail -n1; }
old_started() { grep -q '^sails-server:old1 | .*up -d --no-deps server' "$LOG"; }

# --- new -> new, no contract applied: the previous server comes back on db.env
setup new current=old1 current_creds=new
READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded although the new server never became ready"
old_started || fail "the previous server (new creds, no contract migration) was not restarted"
[ "$(state_val current)" = old1 ] || fail "state current is not old1: $(cat "$H/state")"
pass "failed start, previous ran as sails_runtime, no contract migration applied: previous restarted"

# --- new -> new, a contract migration applied: refused
setup new current=old1 current_creds=new
APPLIED="20260921121000_event_projection_claims,20261122120000_escrow_type_drop_default" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started && fail "the previous server was restarted although a contract migration is applied"
grep -q "escrow_type_drop_default" "$WORK/out" || fail "the refusal does not name the contract migration: $(tail -5 "$WORK/out")"
pass "failed start, contract migration applied: the previous server is NOT restarted and the migration is named"

# --- new -> new, applied state unreadable: fail-closed
setup new current=old1 current_creds=new
APPLIED=unreadable READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started && fail "the previous server was restarted although the applied migrations could not be read"
pass "failed start, applied migrations unreadable: fail-closed, previous not restarted"

# --- legacy: restore of THIS update's backup, then the legacy credential, then the previous server
setup legacy current=old1
HAS_DB=1 READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
drop="$(line_of 'drop schema public cascade')"; rest="$(line_of 'pg_restore -h')"; up="$(last_line_of 'up -d --no-deps server')"
[ -n "$drop" ] && [ -n "$rest" ] && [ -n "$up" ] && [ "$drop" -lt "$rest" ] && [ "$rest" -lt "$up" ] || fail "legacy rollback order is wrong: drop=$drop restore=$rest up=$up"
old_started || fail "the legacy previous server was not started"
[ "$(cat "$S/db.env")" = "$LEGACY" ] || fail "db.env is not the legacy credential after the rollback"
grep -q '^DATABASE_URL=postgresql://sails_runtime:' "$S/db.env.upgraded" || fail "the upgraded db.env was not kept as db.env.upgraded"
[ "$(state_val current)" = old1 ] && [ "$(state_val current_creds)" = legacy ] || fail "state after the legacy rollback: $(cat "$H/state")"
pass "failed start of an upgraded legacy installation: backup restored, db.env back to the legacy credential, previous started, upgraded db.env kept"

# --- legacy but this update took no backup (empty database): nothing to restore, previous NOT started
setup legacy current=old1
HAS_DB=0 READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started && fail "a legacy previous server was started without a backup to restore"
grep -q 'drop schema' "$LOG" && fail "the database was emptied without a backup"
pass "legacy, no backup taken: nothing is dropped, nothing restarted"

# --- manual rollback
setup new current=new2 current_creds=new previous=old1 previous_creds=legacy
manual_rollback && fail "manual rollback of a legacy previous version succeeded"
grep -q "without losing data" "$WORK/out" || fail "the STOP message is missing: $(cat "$WORK/out")"
grep -q 'up -d' "$LOG" && fail "something was started by a refused manual rollback"
pass "manual rollback, previous ran as the administrator: STOP, nothing started"

setup new current=new2 current_creds=new previous=old1 previous_creds=new
manual_rollback || fail "manual rollback of a sails_runtime previous version failed: $(tail -4 "$WORK/out")"
old_started || fail "the previous server was not restarted"
[ "$(state_val current)" = old1 ] && [ "$(state_val previous)" = new2 ] && [ "$(state_val previous_creds)" = new ] || fail "state after the manual rollback: $(cat "$H/state")"
pass "manual rollback, sails_runtime previous, no contract migration: restarted, versions swapped"

setup new current=new2 current_creds=new previous=old1 previous_creds=new
APPLIED=20261122122000_f4_escrow_commitment_binding manual_rollback && fail "manual rollback succeeded with a contract migration applied"
old_started && fail "the previous server was restarted"
pass "manual rollback with a contract migration applied: refused"

# --- update records the credential era
setup legacy current=old1
update || fail "an upgrade of a legacy installation failed: $(tail -5 "$WORK/out")"
[ "$(state_val previous_creds)" = legacy ] && [ "$(state_val current_creds)" = new ] || fail "state after a successful upgrade: $(cat "$H/state")"
pass "successful upgrade records previous_creds=legacy, current_creds=new"
echo "PASS: self-host rollback by effective state (K5)"
