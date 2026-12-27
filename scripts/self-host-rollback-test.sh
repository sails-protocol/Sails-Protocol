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
  *'readdirSync("prisma/migrations")'*) printf '%s' "${SHIPPED:-$BASE_NAME,${APPLIED:-},${APPLIED_BEFORE:-}}" | tr ',' '\n' ;;
  *to_regclass*)
    # ASK_FAIL: `always`, or `first` = only until the server is stopped.
    case "${ASK_FAIL:-}" in always) exit 1 ;; first) grep -q 'stop server' "$CALL_LOG" || exit 1 ;; esac
    [ "${HAS_DB:-1}" = 1 ] && echo public._prisma_migrations ;;
  *pg_dump*) echo PGDMP-complete ;;
  *"from public._prisma_migrations"*)
    # APPLIED_BEFORE (when set) answers up to the FIRST read after the server stopped (the snapshot `update` takes before it changes anything); APPLIED every later one.
    if [ -n "${APPLIED_BEFORE:-}" ] && [ ! -e "$CALL_LOG.cnt" ]; then ! grep -q 'stop server' "$CALL_LOG" || touch "$CALL_LOG.cnt"; printf '%s' "$APPLIED_BEFORE" | tr ',' '\n'; exit 0; fi
    [ "${APPLIED:-}" = unreadable ] && exit 1
    printf '%s' "${APPLIED:-20260921121000_event_projection_claims}" | tr ',' '\n' ;;
  *"run --rm --name "*" migrate") [ -z "${MIGRATE_FAIL:-}" ] || exit 1 ;;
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
  shift; printf '%s\n' "$@" >"$H/state"; : >"$LOG"; rm -f "$LOG.cnt"
}
# The snapshot an earlier update left (what was applied before the update that installed the current version).
snapshot() { { echo "# test snapshot"; printf '%s' "$1" | tr ',' '\n'; echo; } >"$H/applied-before"; }
BASE="20260921121000_event_projection_claims"
CONTRACT="20261122120000_escrow_type_drop_default"
sh_env() { PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" BASE_NAME="$BASE" SAILS_NODE_HOME="$H" SAILS_READY_TIMEOUT=2 SAILS_MIGRATE_TIMEOUT=30 "$@"; }
update() { rm -f "$LOG.cnt"; ( sh_env bash deploy/self-host/sails-node update "${TAG:-new2}" ) >"$WORK/out" 2>&1; }
manual_rollback() { ( sh_env bash deploy/self-host/sails-node rollback ) >"$WORK/out" 2>&1; }
line_of() { grep -n -m1 -e "$1" "$LOG" | cut -d: -f1 || true; }
last_line_of() { grep -n -e "$1" "$LOG" | tail -1 | cut -d: -f1 || true; }
state_val() { sed -n "s/^$1=//p" "$H/state" | tail -n1; }
old_started() { grep -q '^sails-server:old1 | .*up -d --no-deps server' "$LOG"; }

# --- new -> new, nothing contracted by this update: the previous server comes back on db.env
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded although the new server never became ready"
old_started || fail "the previous server (new creds, nothing contracted by this update) was not restarted"
[ "$(state_val current)" = old1 ] || fail "state current is not old1: $(cat "$H/state")"
[ -s "$H/applied-before" ] || fail "update did not record the applied-before snapshot"
pass "failed start, previous ran as sails_runtime, nothing contracted by this update: previous restarted"

# --- H1 (GK-1): a contract migration applied BEFORE this update was already known to the previous version: it must not block the rollback forever
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE,$CONTRACT" APPLIED="$BASE,$CONTRACT" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started || fail "a contract migration applied BEFORE the update blocked the rollback (the check is not a delta)"
pass "contract migration applied before the update: the rollback is NOT blocked (delta, not absolute)"

# --- new -> new, THIS update applied a contract migration: refused
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE,$CONTRACT" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started && fail "the previous server was restarted although this update applied a contract migration"
grep -q "escrow_type_drop_default" "$WORK/out" || fail "the refusal does not name the contract migration: $(tail -5 "$WORK/out")"
pass "failed start, this update applied a contract migration: the previous server is NOT restarted and the migration is named"

# --- new -> new, applied state unreadable at rollback time: fail-closed
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED=unreadable READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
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

setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE"
manual_rollback || fail "manual rollback of a sails_runtime previous version failed: $(tail -4 "$WORK/out")"
old_started || fail "the previous server was not restarted"
[ "$(state_val current)" = old1 ] && [ "$(state_val previous)" = new2 ] && [ "$(state_val previous_creds)" = new ] || fail "state after the manual rollback: $(cat "$H/state")"
pass "manual rollback, sails_runtime previous, nothing contracted since the snapshot: restarted, versions swapped"

setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE,$CONTRACT"
APPLIED="$BASE,$CONTRACT" manual_rollback || fail "a contract migration already in the snapshot blocked the manual rollback: $(tail -4 "$WORK/out")"
pass "manual rollback, contract migration present in the snapshot: allowed (delta)"

setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE"
APPLIED="$BASE,20261122122000_f4_escrow_commitment_binding" manual_rollback && fail "manual rollback succeeded with a contract migration added since the snapshot"
old_started && fail "the previous server was restarted"
pass "manual rollback, contract migration added since the snapshot: refused"

setup new current=new2 current_creds=new previous=old1 previous_creds=new
manual_rollback && fail "manual rollback succeeded without an applied-before snapshot"
old_started && fail "the previous server was restarted without a snapshot"
pass "manual rollback without an applied-before snapshot: fail-closed"

# --- H2 (GK-1): a missing or empty contract list is a refusal, never "nothing to worry about"
KIT="$WORK/kit"; rm -rf "$KIT"; mkdir -p "$KIT/deploy"; cp -r deploy/self-host "$KIT/deploy/self-host"
for variant in missing empty; do
  setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE"
  if [ "$variant" = missing ]; then rm -f "$KIT/deploy/self-host/contract-migrations.list"; else echo "# no names" >"$KIT/deploy/self-host/contract-migrations.list"; fi
  ( sh_env bash "$KIT/deploy/self-host/sails-node" rollback ) >"$WORK/out" 2>&1 && fail "manual rollback succeeded with a $variant contract list"
  old_started && fail "the previous server was restarted with a $variant contract list"
  pass "contract list $variant: the rollback is refused (fail-closed)"
done

# --- H3 (GK-1): re-running update for the version already deployed must not replace the snapshot of the update that installed it
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE,$CONTRACT" update || fail "the update that applies a contract migration failed: $(tail -5 "$WORK/out")"
[ "$(state_val previous)" = old1 ] || fail "previous is not old1 after the first update: $(cat "$H/state")"
APPLIED_BEFORE="$BASE,$CONTRACT" APPLIED="$BASE,$CONTRACT" update || fail "the re-run of the same version failed: $(tail -5 "$WORK/out")"
[ ! -e "$H/applied-before.next" ] || fail "the re-run left applied-before.next behind"
grep -qx "$CONTRACT" "$H/applied-before" && fail "the re-run replaced the snapshot of the update that installed the version (the contract migration is now 'known')"
: >"$LOG"; APPLIED="$BASE,$CONTRACT" manual_rollback && fail "rollback succeeded onto a schema the previous version never knew (re-run overwrote the snapshot)"
old_started && fail "the previous server was restarted after a re-run of the same version"
grep -q "escrow_type_drop_default" "$WORK/out" || fail "the refusal does not name the contract migration: $(tail -4 "$WORK/out")"
pass "update N applies a contract, update N again, rollback: still refused and named (the snapshot of the installing update is kept)"

# --- a retried update keeps the snapshot of the transition it is retrying
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE,$CONTRACT" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
: >"$LOG"; APPLIED="$BASE,$CONTRACT" READY_FAIL_IMAGE=sails-server:new2 update && fail "update succeeded"
old_started && fail "the retry restarted the previous server on a schema it never knew"
: >"$LOG"; APPLIED="$BASE,$CONTRACT" manual_rollback && fail "rollback after a retry succeeded"
old_started && fail "the previous server was restarted by a rollback after a retry"
pass "failed update, retried, failed again: the previous server is still not restarted"

# --- the migration job fails after a contract migration started: the quiesced server is not resumed
for state in "$BASE,$CONTRACT" unreadable; do
  setup new current=old1 current_creds=new
  APPLIED_BEFORE="$BASE" APPLIED="$state" MIGRATE_FAIL=1 update && fail "update succeeded although the migration job failed"
  old_started && fail "the previous server was resumed (applied: $state)"
  grep -q "is NOT started" "$WORK/out" || fail "the refusal message is missing: $(tail -4 "$WORK/out")"
done
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE,20990101000000_additive" MIGRATE_FAIL=1 update && fail "update succeeded"
old_started || fail "an unlisted migration blocked the resume of the previous server: $(tail -4 "$WORK/out")"
setup legacy current=old1
HAS_DB=1 APPLIED_BEFORE="$BASE" APPLIED="$BASE,20990101000000_additive" MIGRATE_FAIL=1 update && fail "update succeeded"
old_started && fail "a legacy server was resumed on a changed schema"
pass "failed migration job: resumed only on a schema the previous server can write to"

# --- going back from another checkout: a rollback refused here is refused there too
NEWER=20261222120000_commitment_pairs_v3_tag
OLDKIT="$WORK/oldkit"; mkdir -p "$OLDKIT/deploy" "$OLDKIT/prisma/migrations/$BASE"; cp -r deploy/self-host "$OLDKIT/deploy/self-host"
grep -vx "$NEWER" deploy/self-host/contract-migrations.list >"$OLDKIT/deploy/self-host/contract-migrations.list"
from_oldkit() { ( sh_env bash "$OLDKIT/deploy/self-host/sails-node" "$@" ) >"$WORK/out" 2>&1; }
setup new current=old1 current_creds=new
APPLIED_BEFORE="$BASE" APPLIED="$BASE,$NEWER" update || fail "the update failed: $(tail -5 "$WORK/out")"
[ ! -e "$H/applied-before" ] && grep -qx "$NEWER" "$H/rollback-refused" || fail "the refusal was not recorded for other checkouts"
: >"$LOG"; APPLIED="$BASE,$NEWER" from_oldkit rollback && fail "a checkout whose list lacks the migration rolled back"
old_started && fail "the previous server was restarted from another checkout"
grep -q "$NEWER" "$WORK/out" || fail "the refusal does not name the migration: $(tail -4 "$WORK/out")"
pass "rollback refused by this update: refused from another checkout too"
: >"$LOG"; TAG=new3 APPLIED_BEFORE="$BASE,$NEWER" APPLIED="$BASE,$NEWER,20990101000000_additive" update || fail "the next update failed: $(tail -5 "$WORK/out")"
[ ! -e "$H/rollback-refused" ] && [ -s "$H/applied-before" ] || fail "an update that adds nothing listed kept the old refusal"
pass "the next update without a listed migration clears the refusal"

# --- the migration job fails: whatever it applied is judged before a rollback is possible again, from any checkout
fail_job() { : >"$LOG"; TAG=new3 APPLIED_BEFORE="$BASE" APPLIED="$1" MIGRATE_FAIL=1 update && fail "update succeeded although the migration job failed"; : >"$LOG"; }
installed() { setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE"; }
for state in "$BASE,$NEWER" unreadable; do
  installed; fail_job "$state"
  APPLIED="$BASE,$NEWER" from_oldkit rollback && fail "a failed migration job left the rollback open to another checkout (applied: $state)"
  old_started && fail "the previous server was restarted after a failed migration job (applied: $state)"
done
fail_job "$BASE"
from_oldkit rollback || fail "a retry that applied nothing did not give the rollback back: $(tail -4 "$WORK/out")"
installed; fail_job "$BASE,20990101000000_additive"
APPLIED="$BASE,20990101000000_additive" manual_rollback || fail "a failed job that applied nothing listed blocked the rollback: $(tail -4 "$WORK/out")"
old_started || fail "the previous server was not restarted"
pass "failed migration job: rollback refused unless nothing listed was applied"

# --- update to a version that lacks applied migrations: judged by the list; one this checkout does not have either is a refusal; nothing is stopped
older() { setup new current=new2 current_creds=new; ( APPLIED="$1" SHIPPED="$2" sh_env bash "${3:-.}/deploy/self-host/sails-node" update old1 ) >"$WORK/out" 2>&1; }
refused() { # what migration
  grep -q 'stop server' "$LOG" && fail "$1: the running server was stopped"
  grep -q 'run --rm --name' "$LOG" && fail "$1: a job ran"
  grep -q "$2" "$WORK/out" || fail "$1: wrong refusal: $(tail -4 "$WORK/out")"
  pass "update to an older version, $1: refused, the running server is not touched"
}
older "$BASE,$NEWER" "$BASE" && fail "an older version was installed over a listed migration"
refused "listed migration" "$NEWER"
older "$BASE,$NEWER" "$BASE" "$OLDKIT" && fail "an older checkout installed itself over a migration it does not have"
refused "migration unknown to the checkout" "$NEWER"
older unreadable "$BASE" && fail "an older version was installed without knowing what is applied"
refused "applied migrations unreadable" "could not be read from the database"
older "$BASE" "," && fail "a version whose migrations could not be read was installed"
refused "image without a readable list" "could not be read from its image"
# A list that cannot be used is a refusal, also for a migration this checkout has (the names below are real directories).
LISTKIT="$WORK/listkit"; mkdir -p "$LISTKIT/deploy" "$LISTKIT/prisma/migrations/$BASE" "$LISTKIT/prisma/migrations/$NEWER"; cp -r deploy/self-host "$LISTKIT/deploy/self-host"
LIST="$LISTKIT/deploy/self-host/contract-migrations.list"
older "$BASE,$NEWER" "$BASE" "$LISTKIT" && fail "the control of the list variants installed an older version"
refused "complete list (control)" "$NEWER"
for variant in missing empty comments directory; do
  rm -rf "$LIST"
  case "$variant" in empty) : >"$LIST" ;; comments) printf '# no names\n\n' >"$LIST" ;; directory) mkdir "$LIST" ;; esac
  older "$BASE,$NEWER" "$BASE" "$LISTKIT" && fail "an older version was installed with an unusable contract list ($variant)"
  refused "contract list $variant" "contract-migrations.list is missing, unreadable or has no names"
done
# A step of the comparison that fails is a refusal, not "no difference". Each tool fails always, then only once the migration job has run.
for tool in comm sort grep; do
  real="$(command -v "$tool")"; only=':'
  if [ "$tool" = grep ]; then only='case " $* " in *" -Fx "*|*" -qFx "*) ;; *) exec "$REAL" "$@" ;; esac'; fi # only the search in the list
  printf '#!/usr/bin/env bash\nREAL="%s"\n%s\nif [ -n "${AFTER_JOB:-}" ]; then "%s" -q "run --rm --name" "$CALL_LOG" || exec "$REAL" "$@"; fi\nexit 2\n' "$real" "$only" "$(command -v grep)" >"$WORK/$tool"; chmod +x "$WORK/$tool"
  mv "$WORK/$tool" "$WORK/bin/$tool"
  older "$BASE,$NEWER" "$BASE" && fail "an older version was installed although the migrations could not be compared ($tool)"
  refused "$tool fails" "could not be compared"
  setup new current=new2 current_creds=new previous=old1 previous_creds=new; snapshot "$BASE"
  APPLIED="$BASE,$NEWER" manual_rollback && fail "a rollback was allowed although the migrations could not be compared ($tool)"
  old_started && fail "the previous server was restarted although the migrations could not be compared ($tool)"
  setup new current=old1 current_creds=new
  AFTER_JOB=1 APPLIED_BEFORE="$BASE" APPLIED="$BASE,$NEWER" MIGRATE_FAIL=1 update && fail "update succeeded although the migration job failed"
  old_started && fail "the previous server was started again after a failed job although the migrations could not be compared ($tool)"
  rm -f "$WORK/bin/$tool"; hash -r
  pass "$tool fails: no rollback, and no previous server after a failed job"
done
# The database does not answer the first question: refused after the stop too, whether or not it answers by then, and nothing is left changed.
for ask in always first; do
  setup new current=new2 current_creds=new previous=old0 previous_creds=new; snapshot "$BASE"; before="$(cat "$H/state" "$H/applied-before")"
  ( APPLIED="$BASE,$NEWER" SHIPPED="$BASE" ASK_FAIL="$ask" sh_env bash deploy/self-host/sails-node update old1 ) >"$WORK/out" 2>&1 && fail "an older version was installed without asking what is applied (ask: $ask)"
  grep -q 'run --rm --name\|pg_dump\|up -d server' "$LOG" && fail "something ran after the refusal (ask: $ask)"
  grep -q '^sails-server:new2 | .*up -d --no-deps server' "$LOG" || fail "the running version was not started again (ask: $ask)"
  [ "$(cat "$H/state" "$H/applied-before")" = "$before" ] && [ -z "$(ls "$H/backups")" ] && [ "$(ls "$H" | tr '\n' ' ')" = "applied-before backups secrets state " ] || fail "the refusal left something changed (ask: $ask): $(ls "$H" | tr '\n' ' ')"
  pass "database does not answer ($ask): refused, no job, no backup, same state, running version started again"
done
# the current version again, after an update that failed: it is not a repeat if the database moved past it
again() { setup new current=old1 current_creds=new; ( TAG=new2 APPLIED_BEFORE="$BASE" APPLIED="$1" MIGRATE_FAIL=1 update ) && fail "update succeeded although the migration job failed"; : >"$LOG"; ( APPLIED="$1" SHIPPED="$2" sh_env bash deploy/self-host/sails-node update old1 ) >"$WORK/out" 2>&1; }
again "$BASE,$NEWER" "$BASE" && fail "the current version was started again over a listed migration"
refused "current version after a failed update" "$NEWER"
grep -q 'up -d server' "$LOG" && fail "the current version was started again over a listed migration"
again "$BASE,20990101000000_additive" "$BASE,20990101000000_additive" || fail "repeating the current version was blocked: $(tail -4 "$WORK/out")"
again "$BASE" "$BASE" || fail "a failed update that applied nothing blocked the current version: $(tail -4 "$WORK/out")"
pass "current version again: installed when the database has only what it ships"
older "$BASE,20261224120000_function_search_path" "$BASE" || fail "a migration that allows going back blocked it: $(tail -4 "$WORK/out")"
pass "update to an older version, migration that allows going back: installed"

# --- update records the credential era
setup legacy current=old1
update || fail "an upgrade of a legacy installation failed: $(tail -5 "$WORK/out")"
[ "$(state_val previous_creds)" = legacy ] && [ "$(state_val current_creds)" = new ] || fail "state after a successful upgrade: $(cat "$H/state")"
pass "successful upgrade records previous_creds=legacy, current_creds=new"
echo "PASS: self-host rollback by effective state (K5)"
