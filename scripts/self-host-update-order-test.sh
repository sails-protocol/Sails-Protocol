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
  *to_regclass*) [ -z "${ASK_FAIL:-}" ] || exit 1; [ "${HAS_DB:-0}" = 1 ] && echo public._prisma_migrations ;;
  *pg_dump*) case "${DUMP:-ok}" in ok) echo PGDMP-complete ;; fail) echo PGDMP-partial; exit 1 ;; empty) ;; unreadable) echo garbage ;; esac ;;
  *"pg_restore --list"*) [ "${DUMP:-ok}" != unreadable ] || exit 1 ;;
  *"information_schema.tables"*) if [ -n "${TABLES_AFTER:-}" ] && grep -q 'pg_restore -h' "$CALL_LOG"; then echo "$TABLES_AFTER"; else echo "${TABLES:-0}"; fi ;;
  *"count(*) from pg_stat_activity"*) echo "${SESSIONS:-0}" ;;
  *"create role restore_"*) [ -z "${LOGIN_FAIL:-}" ] || exit 1 ;;
  *"drop database"*) [ -z "${DROP_FAIL:-}" ] || exit 1 ;;
  *"reassign owned"*) [ -z "${ROLE_FAIL:-}" ] || exit 1 ;;
  *"pg_restore -h"*) [ -z "${LOAD_FAIL:-}" ] || exit 1 ;;
  "image inspect "*) [ -z "${NO_IMAGE:-}" ] || exit 1 ;;
  *"tar czf"*) # the evidence snapshot: write a real, empty archive where the kit expects it
    dir=""; name=""; prev=""
    for a in "$@"; do case "$a" in *:/backup) dir="${a%:/backup}" ;; evidence-*.tar.gz) name="$a" ;; esac; done
    mkdir -p "$dir/.empty" && tar czf "$dir/$name" -C "$dir/.empty" . ;;
  *NEW_ENDPOINT*) [ -z "${COPY_FAIL:-}" ] || exit 1 ;;
  *"find /old"*) [ -z "${SWAP_FAIL:-}" ] || exit 1 ;;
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
if ASK_FAIL=1 run_update "" 1 1 ok; then fail "update succeeded although the database could not be asked whether it holds data"; fi
grep -q "could not ask the database whether it holds data" "$WORK/out" || fail "wrong refusal: $(tail -3 "$WORK/out")"
grep -q 'run --rm .*bootstrap\|run --rm .*migrate' "$LOG" && fail "the database was touched although it could not be asked whether it holds data"
grep -q 'up -d --no-deps server' "$LOG" || fail "the previous server was not started again after the refusal"
pass "the database cannot be asked whether it holds data: update refused, nothing touched, previous server started again"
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
# ---- restore: the roles exist before pg_restore, and ownership is handed over after it ------------------------------------------------
mkdir -p "$S"; rm -f "$S"/db.env*; echo "A=1" >"$S/admin.env"; echo "MIGRATION_DATABASE_URL=postgresql://sails_migrator:m@postgres:5432/sails" >"$S/migrate.env"; echo "DATABASE_URL=postgresql://sails_runtime:r@postgres:5432/sails" >"$S/db.env"
echo "current=old1" >"$WORK/home/state"; echo PGDMP >"$WORK/some.dump"; : >"$LOG"
( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" SAILS_RESTORE_UNVERIFIED=1 SAILS_NODE_HOME="$WORK/home" bash deploy/self-host/sails-node restore "$WORK/some.dump" ) >"$WORK/out" 2>&1 || fail "restore failed: $(tail -5 "$WORK/out")"
boot="$(line_of 'run --rm .*bootstrap')"; rest="$(line_of 'pg_restore -h')"; again="$(grep -n 'run --rm .*bootstrap' "$LOG" | tail -1 | cut -d: -f1)"
[ -n "$boot" ] && [ -n "$rest" ] && [ "$boot" -lt "$rest" ] && [ "$again" -gt "$rest" ] || fail "restore order is wrong: bootstrap=$boot pg_restore=$rest bootstrap-after=$again"
pass "restore: roles created, then pg_restore, then ownership handed back"
# The load has its own login: made before it, closed right after it, removed before the ownership step; never the administrator.
R='restore_[0-9_]*'
restore() { : >"$LOG"; ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" SAILS_RESTORE_UNVERIFIED=1 SAILS_NODE_HOME="$WORK/home" bash deploy/self-host/sails-node restore "$WORK/some.dump" ) >"$WORK/out" 2>&1; }
restore || fail "restore failed: $(tail -5 "$WORK/out")"
made="$(line_of "create role $R login")"; rest="$(line_of "pg_restore -h 127.0.0.1 -U $R -d sails ")"; shut="$(line_of "alter role $R nologin")"; ended="$(line_of 'pg_terminate_backend')"; gone="$(line_of "revoke all on database sails from $R; drop role")"; again="$(grep -n 'run --rm .*bootstrap' "$LOG" | tail -1 | cut -d: -f1)"
[ -n "$made" ] && [ -n "$rest" ] && [ -n "$shut" ] && [ -n "$ended" ] && [ -n "$gone" ] && [ "$made" -lt "$rest" ] && [ "$rest" -lt "$shut" ] && [ "$shut" -lt "$ended" ] && [ "$ended" -lt "$gone" ] && [ "$gone" -lt "$again" ] || fail "order of the load is wrong: create=$made pg_restore=$rest nologin=$shut terminate=$ended drop=$gone bootstrap=$again"
if LOAD_FAIL=1 restore; then fail "restore succeeded although pg_restore failed"; fi
shut="$(line_of "alter role $R nologin")"; undo="$(line_of "alter schema public owner to sails_migrator; drop owned by $R; drop role")"
[ -n "$shut" ] && [ -n "$undo" ] && [ "$shut" -lt "$undo" ] || fail "a failed load was not undone: nologin=$shut undo=$undo"
grep -q "the database is empty and you can retry" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
grep -q 'run --rm .*migrate' "$LOG" && fail "the migration job ran after a failed load"
if LOAD_FAIL=1 TABLES_AFTER=3 restore; then fail "restore succeeded although pg_restore failed"; fi
grep -q "could not undo the load" "$WORK/out" || fail "tables were left and the kit did not say so: $(tail -3 "$WORK/out")"
if ROLE_FAIL=1 restore; then fail "restore succeeded although the login of the load was not removed"; fi
grep -q "could not remove the login of the load" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
grep -q 'run --rm .*migrate' "$LOG" && fail "the migration job ran although the login of the load was not removed"
for left in 1 ""; do # a session that outlived the request to end, and an answer that never came
  if SESSIONS="${left:-none}" restore; then fail "restore went on although a session of the load was not known to be over (${left:-no answer})"; fi
  grep -q "could not prepare or close the login of the load" "$WORK/out" && grep -q "could not undo the load" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
  grep -q "pg_restore FAILED" "$WORK/out" && fail "the backup was blamed for a session that did not end"
  grep -qE 'reassign owned|drop role|run --rm .*migrate' "$LOG" && fail "the restore went on with a session of the load open"
done
if LOGIN_FAIL=1 restore; then fail "restore succeeded although the login of the load was not created"; fi
grep -q "could not create the login of the load" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
grep -q 'pg_restore -h' "$LOG" && fail "the backup was loaded without its login"
pass "restore: the load has its own login, closed and removed after it; a failed load is undone and counted; a session left open stops it"
cp "$S/db.env" "$WORK/db.env.keep"
for missing in legacy admin.env migrate.env; do
  case "$missing" in legacy) echo "DATABASE_URL=postgresql://sails:legacypw@postgres:5432/sails" >"$S/db.env" ;; *) mv "$S/$missing" "$WORK/moved" ;; esac
  if restore; then fail "restore ran without the separate roles ($missing)"; fi
  grep -q "no separate database roles" "$WORK/out" || fail "wrong refusal ($missing): $(tail -3 "$WORK/out")"
  [ ! -s "$LOG" ] || fail "something was called before the refusal ($missing): $(cat "$LOG")"
  case "$missing" in legacy) cp "$WORK/db.env.keep" "$S/db.env" ;; *) mv "$WORK/moved" "$S/$missing" ;; esac
done
pass "restore without the separate roles: refused before any call"
: >"$LOG"
( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" NO_IMAGE=1 SAILS_RESTORE_UNVERIFIED=1 SAILS_NODE_HOME="$WORK/home" bash deploy/self-host/sails-node restore "$WORK/some.dump" ) >"$WORK/out" 2>&1 || fail "restore without images failed: $(tail -5 "$WORK/out")"
build="$(line_of 'build --target')"; boot="$(line_of 'run --rm .*bootstrap')"
[ -n "$build" ] && [ "$build" -lt "$boot" ] || fail "restore on a host without images did not build them first: build=$build bootstrap=$boot"
pass "restore on a host without images builds them first"

# ---- verify-backup --deep: the scratch database takes no other login, and one that could not be removed is an error ------------------
deep() { : >"$LOG"; ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" TABLES=40 DROP_FAIL="${1:-}" SAILS_RESTORE_UNVERIFIED=1 SAILS_NODE_HOME="$WORK/home" bash deploy/self-host/sails-node verify-backup "$WORK/some.dump" --deep ) >"$WORK/out" 2>&1; }
deep || fail "verify-backup --deep failed: $(tail -5 "$WORK/out")"
made="$(line_of 'create database verify_[0-9_]* connection limit 0')"; rest="$(line_of 'pg_restore -h')"; gone="$(line_of 'drop database verify_[0-9_]* with (force)')"
[ -n "$made" ] && [ -n "$gone" ] && [ "$made" -lt "$rest" ] && [ "$rest" -lt "$gone" ] || fail "scratch database order is wrong: create=$made pg_restore=$rest drop=$gone"
closed="$(line_of 'revoke all on database verify_[0-9_]* from public; alter database verify_[0-9_]* connection limit -1')"; own="$(line_of 'pg_restore -h 127.0.0.1 -U restore_[0-9_]* -d verify_')"; role="$(line_of 'drop role restore_[0-9_]*$')"
[ -n "$closed" ] && [ -n "$own" ] && [ -n "$role" ] && [ "$made" -lt "$closed" ] && [ "$closed" -lt "$own" ] && [ "$gone" -lt "$role" ] || fail "the scratch load is wrong: closed=$closed pg_restore=$own drop role=$role"
if deep 1; then fail "verify-backup --deep succeeded although the scratch database was not removed"; fi
grep -q "could not remove the scratch database verify_" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
pass "verify-backup --deep: scratch database closed from its creation, removed after the restore, and an error when it is not removed"
if SESSIONS=1 deep; then fail "verify-backup --deep succeeded although a session of the load was still open"; fi
grep -q "says nothing about the backup" "$WORK/out" && ! grep -q "not restorable" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
if LOGIN_FAIL=1 deep; then fail "verify-backup --deep succeeded although its login was not created"; fi
grep -q "says nothing about the backup" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
if LOAD_FAIL=1 deep; then fail "verify-backup --deep succeeded although pg_restore failed"; fi
grep -q "not restorable" "$WORK/out" || fail "wrong message: $(tail -3 "$WORK/out")"
pass "verify-backup --deep: a problem with its own login is never reported as a bad backup"
raw="$(grep -c 'exec -T .*postgres' deploy/self-host/sails-node)"
[ "$raw" = 1 ] && grep -q "^db_exec() { compose exec -T -e PGOPTIONS='-c search_path=pg_catalog,pg_temp -c restrict_nonsystem_relation_kind=view,foreign-table' postgres " deploy/self-host/sails-node || fail "a database command does not go through db_exec ($raw direct calls)"
grep -q 'exec -T -e PGOPTIONS=-c search_path=pg_catalog,pg_temp .* postgres psql' "$LOG" || fail "the session settings did not reach the database command"
pass "every database command carries the fixed session settings"

# ---- the TLS proxy is started with the tls profile, and only then ---------------------------------------------------------------------
run_update "" 0 || fail "update failed"
grep -q 'up -d --no-deps caddy' "$LOG" && fail "caddy was started without the tls profile"
COMPOSE_PROFILES=evidence-store,tls run_update "" 0 || fail "update with the tls profile failed: $(tail -5 "$WORK/out")"
up="$(line_of 'up -d server')"; caddy="$(line_of 'up -d --no-deps caddy')"
[ -n "$caddy" ] && [ "$up" -lt "$caddy" ] || fail "caddy was not started after the server: server=$up caddy=$caddy"
pass "tls profile: caddy started after the server is ready"

# ---- evidence key rotation: the server is stopped before the snapshot and returns only when the store is whole ----------------------
echo "WEED_S3_SSE_KEK=00" >"$S/seaweedfs.env"
rotate() { rm -f "$S"/seaweedfs.next.env; : >"$LOG"; echo "current=old1" >"$WORK/home/state"
  ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="" SERVER_RUNNING=1 COPY_FAIL="${1:-}" SWAP_FAIL="${2:-}" COMPOSE_PROFILES=evidence-store SAILS_NODE_HOME="$WORK/home" SAILS_READY_TIMEOUT=4 bash deploy/self-host/sails-node rotate-evidence-key ) >"$WORK/out" 2>&1; }
rotate || fail "rotation failed: $(tail -5 "$WORK/out")"
stop="$(line_of 'stop server')"; snap="$(line_of 'tar czf')"; swap="$(line_of 'find /old')"; up="$(line_of 'up -d --no-deps server')"
[ -n "$stop" ] && [ "$stop" -lt "$snap" ] && [ "$snap" -lt "$swap" ] && [ -n "$up" ] && [ "$up" -gt "$swap" ] || fail "rotation order is wrong: stop=$stop snapshot=$snap swap=$swap start=$up"
rotate 1 && fail "rotation succeeded although the copy failed"
grep -q 'up -d --no-deps server' "$LOG" || fail "the server was not started again after an aborted copy"
rotate "" 1 && fail "rotation succeeded although the swap failed"
grep -q 'up -d --no-deps server' "$LOG" && fail "the server was started over a half-swapped store"
pass "rotation: server stopped throughout; back after success or abort, stopped after a failed swap"
echo "PASS: self-host update quiescence (K2) and legacy upgrade (K4)"
