#!/usr/bin/env bash
# scripts/self-host-update-order-test.sh — DEP-022 work B (K2): `sails-node update` quiesces the running server BEFORE the backup, the
# role bootstrap and the migrations, and starts the previous server again when a step fails. A recording `docker` shim stands in for
# Docker, so the ORDER of the calls is what is asserted. No Docker needed.
#
# Usage: bash scripts/self-host-update-order-test.sh        (from the repo root)
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_ROOT="$PWD"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

mkdir -p "$WORK/bin" "$WORK/home/secrets"
echo "A=1" >"$WORK/home/secrets/server.env"; echo "A=1" >"$WORK/home/secrets/admin.env"
echo "MIGRATION_DATABASE_URL=postgresql://sails_migrator:m@postgres:5432/sails" >"$WORK/home/secrets/migrate.env"
echo "DATABASE_URL=postgresql://sails_runtime:r@postgres:5432/sails" >"$WORK/home/secrets/db.env"
echo "current=old1" >"$WORK/home/state"
LOG="$WORK/calls.log"
cat >"$WORK/bin/docker" <<'SH'
#!/usr/bin/env bash
# Records "<server image> | <args>" and succeeds, except where FAIL_ON names a service that is run.
echo "${SAILS_SERVER_IMAGE:-} | $*" >>"$CALL_LOG"
case "$*" in
  *"ps -q --status running server"*) [ "${SERVER_RUNNING:-1}" = 1 ] && echo abc123 ;;
  *rolsuper*) [ "${SUPER:-t}" = none ] || echo "${SUPER:-t}" ;;
  *to_regclass*) [ "${HAS_DB:-0}" = 1 ] && echo public._prisma_migrations ;;
  *pg_dump*) case "${DUMP:-ok}" in ok) echo PGDMP-complete ;; fail) echo PGDMP-partial; exit 1 ;; empty) ;; unreadable) echo garbage ;; esac ;;
  *"pg_restore --list"*) [ "${DUMP:-ok}" != unreadable ] || exit 1 ;;
  *"run --rm"*"$FAIL_ON"*) [ -n "$FAIL_ON" ] && exit 1 ;;
esac
exit 0
SH
chmod +x "$WORK/bin/docker"

run_update() { # fail_on server_running [has_db] [dump]
  : >"$LOG"; echo "current=old1" >"$WORK/home/state"; rm -rf "$WORK/home/backups"; mkdir -p "$WORK/home/backups"
  ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="$1" SERVER_RUNNING="$2" HAS_DB="${3:-0}" DUMP="${4:-ok}" SUPER="${SUPER:-t}" SAILS_NODE_HOME="$WORK/home" SAILS_READY_TIMEOUT=4 SAILS_MIGRATE_TIMEOUT=30 \
      bash deploy/self-host/sails-node update new2 ) >"$WORK/out" 2>&1
}
line_of() { grep -n -m1 -e "$1" "$LOG" | cut -d: -f1 || true; }

run_update "" 1 || fail "a clean update failed: $(tail -5 "$WORK/out")"
stop="$(line_of 'compose.*stop server')"; boot="$(line_of 'run --rm .*bootstrap')"; mig="$(line_of 'run --rm .*migrate')"; up="$(line_of 'up -d server')"
[ -n "$stop" ] && [ -n "$boot" ] && [ -n "$mig" ] && [ -n "$up" ] || fail "a step is missing from the call log: stop=$stop bootstrap=$boot migrate=$mig up=$up"
[ "$stop" -lt "$boot" ] && [ "$boot" -lt "$mig" ] && [ "$mig" -lt "$up" ] || fail "order is wrong: stop=$stop bootstrap=$boot migrate=$mig up=$up"
pass "clean update: stop server ($stop) < bootstrap ($boot) < migrate ($mig) < start new server ($up)"

run_update "" 0 || fail "an update with no server running failed"
grep -q 'compose.*stop server' "$LOG" && fail "stop was issued although no server was running"
pass "no running server: nothing to stop"

for step in bootstrap migrate; do
  if run_update "$step" 1; then fail "update succeeded although $step failed"; fi
  stop="$(line_of 'compose.*stop server')"; failed="$(line_of "run --rm .*$step")"
  [ "$stop" -lt "$failed" ] || fail "$step ran before the server was stopped"
  resume="$(grep -n 'up -d --no-deps server' "$LOG" | tail -1 | cut -d: -f1)"
  [ -n "$resume" ] && [ "$resume" -gt "$failed" ] || fail "after a failed $step the previous server was not started again"
  sed -n "${resume}p" "$LOG" | grep -q '^sails-server:old1 ' || fail "the restart after a failed $step did not use the previous image: $(sed -n "${resume}p" "$LOG")"
  grep -q 'up -d server' "$LOG" && fail "the NEW server was started after a failed $step"
  pass "failed $step: server stopped first, then the PREVIOUS image (old1) is started again, the new one never"
done
# A running server with no recorded current version cannot be restarted on failure: refuse BEFORE stopping anything.
: >"$LOG"; : >"$WORK/home/state"
if ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" SERVER_RUNNING=1 SAILS_NODE_HOME="$WORK/home" SAILS_READY_TIMEOUT=4 bash deploy/self-host/sails-node update new2 ) >"$WORK/out" 2>&1; then fail "update ran with a server running and no recorded current version"; fi
grep -q "records no current version" "$WORK/out" || fail "the refusal message is missing: $(tail -3 "$WORK/out")"
grep -q 'stop server\|run --rm' "$LOG" && fail "something was stopped or run before the refusal"
pass "server running but no recorded version: refused before anything is stopped"

# A backup that fails (pg_dump dies after writing bytes, an empty dump, a dump pg_restore cannot read) must stop the update BEFORE any migration,
# keep no backup file, and start the PREVIOUS server again. (cmd_backup runs plainly, so `set -e` works inside it; a die inside it is caught by the EXIT trap.)
for dump in fail empty unreadable; do
  if run_update "" 1 1 "$dump"; then fail "update succeeded although the backup was $dump"; fi
  grep -q 'run --rm .*bootstrap\|run --rm .*migrate' "$LOG" && fail "the database was touched after a $dump backup"
  [ -z "$(ls "$WORK/home/backups")" ] || fail "a $dump backup left files behind: $(ls "$WORK/home/backups")"
  resume="$(grep -n 'up -d --no-deps server' "$LOG" | tail -1 | cut -d: -f1)"
  [ -n "$resume" ] || fail "after a $dump backup the previous server was not started again"
  sed -n "${resume}p" "$LOG" | grep -q '^sails-server:old1 ' || fail "restart after a $dump backup did not use the previous image"
  grep -q 'up -d server' "$LOG" && fail "the NEW server was started after a $dump backup"
  pass "$dump backup: no migration, no backup kept, previous server (old1) started again"
done
run_update "" 1 1 ok || fail "a clean update with a database and a good dump failed: $(tail -5 "$WORK/out")"
ls "$WORK/home/backups" | grep -q '\.dump$' || fail "no backup was written by a clean update on an existing database"
pass "existing database, good dump: backup written, then bootstrap and migrate"
# ---- K4: a legacy installation (db.env = the administrator `sails`) is upgraded by update ---------------------------------------------
LEGACY="DATABASE_URL=postgresql://sails:legacypw@postgres:5432/sails"
mk_legacy_home() { rm -f "$WORK/home/secrets/admin.env" "$WORK/home/secrets/migrate.env" "$WORK/home/secrets/db.env"*; echo "$LEGACY" >"$WORK/home/secrets/db.env"; }
S="$WORK/home/secrets"

mk_legacy_home
run_update "" 1 1 ok || fail "a legacy upgrade failed: $(tail -8 "$WORK/out")"
su="$(line_of 'rolsuper')"; stop="$(line_of 'compose.*stop server')"; boot="$(line_of 'run --rm .*bootstrap')"; mig="$(line_of 'run --rm .*migrate')"; up="$(line_of 'up -d server')"
[ -n "$su" ] && [ "$su" -lt "$stop" ] && [ "$stop" -lt "$boot" ] && [ "$boot" -lt "$mig" ] && [ "$mig" -lt "$up" ] || fail "legacy upgrade order is wrong: rolsuper=$su stop=$stop bootstrap=$boot migrate=$mig up=$up"
grep -q '^DATABASE_URL=postgresql://sails_runtime:' "$S/db.env" || fail "db.env is not the runtime credential after the upgrade"
[ "$(cat "$S/db.env.pre-roles")" = "$LEGACY" ] || fail "the legacy db.env was not kept as db.env.pre-roles"
[ -s "$S/admin.env" ] && [ -s "$S/migrate.env" ] && [ ! -e "$S/db.env.next" ] || fail "the upgrade left the secrets directory in the wrong shape"
pass "legacy upgrade: superuser asked first, then stop, bootstrap, migrate, db.env swapped, new server started"

for failing in bootstrap migrate; do
  mk_legacy_home
  if run_update "$failing" 1 1 ok; then fail "a legacy upgrade succeeded although $failing failed"; fi
  [ "$(cat "$S/db.env")" = "$LEGACY" ] || fail "db.env changed although $failing failed: the previous server could not authenticate"
  [ ! -e "$S/db.env.pre-roles" ] || fail "the legacy file was moved although $failing failed"
  grep -q 'up -d server' "$LOG" && fail "the NEW server was started after a failed $failing"
  pass "legacy upgrade, failed $failing: db.env still the legacy credential, previous server restarted, new one never"
done

for notsuper in f none; do
  mk_legacy_home
  if SUPER="$notsuper" run_update "" 1 1 ok; then fail "a legacy upgrade ran although the database did not confirm a superuser (got '$notsuper')"; fi
  grep -q "does not confirm it is a superuser" "$WORK/out" || fail "wrong refusal: $(tail -3 "$WORK/out")"
  [ ! -e "$S/admin.env" ] && [ ! -e "$S/migrate.env" ] && [ ! -e "$S/db.env.next" ] || fail "credentials were staged for a non-superuser"
  grep -q 'stop server\|run --rm' "$LOG" && fail "something was stopped or run for a non-superuser"
  pass "legacy db.env user not confirmed as superuser (got '$notsuper'): refused, nothing staged, nothing stopped"
done
echo "PASS: self-host update quiescence (K2) and legacy upgrade (K4)"
