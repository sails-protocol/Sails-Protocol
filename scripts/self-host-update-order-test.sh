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
echo "A=1" >"$WORK/home/secrets/server.env"; echo "A=1" >"$WORK/home/secrets/admin.env"; echo "A=1" >"$WORK/home/secrets/migrate.env"
echo "current=old1" >"$WORK/home/state"
LOG="$WORK/calls.log"
cat >"$WORK/bin/docker" <<'SH'
#!/usr/bin/env bash
# Records "<server image> | <args>" and succeeds, except where FAIL_ON names a service that is run.
echo "${SAILS_SERVER_IMAGE:-} | $*" >>"$CALL_LOG"
case "$*" in
  *"ps -q --status running server"*) [ "${SERVER_RUNNING:-1}" = 1 ] && echo abc123 ;;
  *"run --rm"*"$FAIL_ON"*) [ -n "$FAIL_ON" ] && exit 1 ;;
esac
exit 0
SH
chmod +x "$WORK/bin/docker"

run_update() { # fail_on server_running
  : >"$LOG"; echo "current=old1" >"$WORK/home/state"
  ( PATH="$WORK/bin:$PATH" CALL_LOG="$LOG" FAIL_ON="$1" SERVER_RUNNING="$2" SAILS_NODE_HOME="$WORK/home" SAILS_READY_TIMEOUT=4 SAILS_MIGRATE_TIMEOUT=30 \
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
echo "PASS: self-host update quiescence (K2)"
