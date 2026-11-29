#!/usr/bin/env bash
# scripts/self-host-secrets-test.sh — DEP-022 work B, K3: the kit creates database credentials only if absent,
# atomically, and STOPs on an invalid existing file. No Docker needed.
#
# Usage: bash scripts/self-host-secrets-test.sh        (from the repo root)
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# shellcheck source=../deploy/self-host/lib-secrets.sh
source deploy/self-host/lib-secrets.sh

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }
ADMIN_URL="postgresql://sails:adminpw@postgres:5432/sails"
sum() { cksum "$1" | cut -d' ' -f1,2; }
# A STOP is `exit 1` inside the function, so it runs in a subshell here.
run() { ( ensure_role_credentials "$@" ) >"$WORK/out" 2>&1; }

S="$WORK/fresh"
run "$S" "$ADMIN_URL" || fail "fresh creation failed: $(cat "$WORK/out")"
for f in admin.env migrate.env db.env; do [ -s "$S/$f" ] || fail "$f was not created"; done
[ ! -e "$S/.roles.lock" ] || fail "the lock was left behind"
[ "$(ls "$S" | grep -c 'tmp' || true)" = 0 ] || fail "a temporary file was left behind"
grep -q "^ADMIN_DATABASE_URL=${ADMIN_URL}$" "$S/admin.env" || fail "admin.env has the wrong admin URL"
mpw="$(env_value "$S/admin.env" SAILS_MIGRATOR_PASSWORD)"; rpw="$(env_value "$S/admin.env" SAILS_RUNTIME_PASSWORD)"
[ "${#mpw}" = 48 ] && [ "${#rpw}" = 48 ] && [ "$mpw" != "$rpw" ] || fail "passwords are not two distinct 48-hex values"
grep -q "^MIGRATION_DATABASE_URL=postgresql://sails_migrator:${mpw}@postgres:5432/sails$" "$S/migrate.env" || fail "migrate.env does not carry the migrator credential"
grep -q "^DATABASE_URL=postgresql://sails_runtime:${rpw}@postgres:5432/sails$" "$S/db.env" || fail "db.env does not carry the runtime credential"
! grep -q "$rpw" "$S/migrate.env" && ! grep -q "$mpw" "$S/db.env" || fail "a role credential leaked into the other role's file"
if [ "$(stat -c %a "$S/admin.env" 2>/dev/null)" = 600 ] || [ "$(uname -s | cut -c1-5)" = MINGW ]; then
  [ "$(uname -s | cut -c1-5)" = MINGW ] || for f in admin.env migrate.env db.env; do [ "$(stat -c %a "$S/$f")" = 600 ] || fail "$f is not mode 600"; done
fi
pass "fresh: three files, distinct CSPRNG passwords, each role only its own credential, no lock or temp left"

before="$(sum "$S/admin.env") $(sum "$S/migrate.env") $(sum "$S/db.env")"
run "$S" "postgresql://sails:OTHER@postgres:5432/sails" || fail "a repeated run failed: $(cat "$WORK/out")"
[ "$before" = "$(sum "$S/admin.env") $(sum "$S/migrate.env") $(sum "$S/db.env")" ] || fail "a repeated run changed an existing credential file"
pass "repeat: existing files are kept byte for byte (not regenerated)"

rm "$S/migrate.env"
run "$S" "$ADMIN_URL" || fail "recreating a missing migrate.env failed"
grep -q "sails_migrator:${mpw}@" "$S/migrate.env" || fail "the recreated migrate.env does not use the password in admin.env"
pass "a missing file is recreated from the passwords already in admin.env"

for broken in "SAILS_RUNTIME_PASSWORD=" ; do
  B="$WORK/broken"; rm -rf "$B"; mkdir -p "$B"
  printf 'ADMIN_DATABASE_URL=%s\nSAILS_MIGRATOR_PASSWORD=%s\n%s\n' "$ADMIN_URL" "$mpw" "$broken" >"$B/admin.env"
  b="$(sum "$B/admin.env")"
  if run "$B" "$ADMIN_URL"; then fail "an admin.env with an empty password was accepted"; fi
  grep -q "NOT regenerated" "$WORK/out" || fail "the STOP message is missing: $(cat "$WORK/out")"
  [ "$b" = "$(sum "$B/admin.env")" ] || fail "the invalid admin.env was modified"
  [ ! -e "$B/db.env" ] && [ ! -e "$B/migrate.env" ] || fail "files were derived from an invalid admin.env"
  [ ! -e "$B/.roles.lock" ] || fail "a STOP left the lock behind"
done
B="$WORK/dup"; mkdir -p "$B"; printf 'ADMIN_DATABASE_URL=%s\nSAILS_MIGRATOR_PASSWORD=a\nSAILS_MIGRATOR_PASSWORD=b\nSAILS_RUNTIME_PASSWORD=c\n' "$ADMIN_URL" >"$B/admin.env"
if run "$B" "$ADMIN_URL"; then fail "a duplicated key was accepted"; fi
pass "an invalid existing admin.env (empty or duplicated value) is a STOP: nothing derived, nothing rewritten, lock released"

C="$WORK/race"; mkdir -p "$C"
for i in 1 2 3 4 5 6; do ( ensure_role_credentials "$C" "$ADMIN_URL" ) >"$WORK/race$i.out" 2>&1 & done
wait || true
ok=0; for i in 1 2 3 4 5 6; do [ -s "$WORK/race$i.out" ] || ok=$((ok + 1)); done
[ "$ok" -ge 1 ] || fail "no concurrent run succeeded"
run "$C" "$ADMIN_URL" || fail "a run after the race failed: $(cat "$WORK/out")"
crp="$(env_value "$C/admin.env" SAILS_RUNTIME_PASSWORD)"
grep -q "sails_runtime:${crp}@" "$C/db.env" || fail "after concurrent creation db.env and admin.env disagree"
pass "concurrent runs: the lock keeps one consistent set of credentials"

D="$WORK/pub"; mkdir -p "$D"; echo one >"$D/x"
echo two | secret_publish "$D/x" && fail "secret_publish overwrote an existing file"
[ "$(cat "$D/x")" = one ] || fail "secret_publish changed an existing file"
pass "secret_publish never overwrites"

# ---- K4: legacy installations -------------------------------------------------------------------------------------------------------
LEG="postgresql://sails:legacypw@postgres:5432/sails"
mk_legacy() { rm -rf "$1"; mkdir -p "$1"; printf 'DATABASE_URL=%s
' "$LEG" >"$1/db.env"; }
snap() { find "$1" -type f | sort | while read -r f; do echo "$f $(cksum <"$f")"; done; }

# update refuses an unknown database user FIRST, touching nothing.
L="$WORK/unknown"; mkdir -p "$L/secrets"; echo "DATABASE_URL=postgresql://someone:x@postgres:5432/sails" >"$L/secrets/db.env"; echo "A=1" >"$L/secrets/server.env"
unknown_before="$(snap "$L")"
if SAILS_NODE_HOME="$L" bash deploy/self-host/sails-node update >"$WORK/unknown.out" 2>&1; then fail "update accepted a db.env naming an unknown user"; fi
grep -q "neither sails_runtime nor the legacy administrator" "$WORK/unknown.out" || fail "the refusal message is missing: $(cat "$WORK/unknown.out")"
[ "$unknown_before" = "$(snap "$L")" ] || fail "the refused update changed the installation directory"
pass "update refuses a db.env naming an unknown user before touching anything"

K="$WORK/k4"; mk_legacy "$K"
[ "$(credential_state "$K")" = legacy ] || fail "credential_state did not see the legacy db.env"
[ "$(credential_state "$WORK/nowhere")" = none ] || fail "credential_state did not report none"
before_db="$(cksum <"$K/db.env")"
# GK-1 note 4: a legacy db.env (administrator `sails`) next to a NEW admin.env must not pass as valid and kept.
if ( ensure_role_credentials "$K" "$LEG" ) >"$WORK/out" 2>&1; then fail "ensure_role_credentials kept a legacy db.env as valid"; fi
grep -q "does not name sails_runtime" "$WORK/out" || fail "wrong STOP message: $(cat "$WORK/out")"
[ "$before_db" = "$(cksum <"$K/db.env")" ] || fail "the legacy db.env was modified"
rm -f "$K/admin.env" "$K/migrate.env"
pass "an existing db.env naming the administrator is a STOP in ensure_role_credentials (never kept as valid)"

legacy_roles_stage "$K" || fail "staging failed"
[ "$before_db" = "$(cksum <"$K/db.env")" ] || fail "staging changed db.env"
grep -q "^ADMIN_DATABASE_URL=${LEG}$" "$K/admin.env" || fail "admin.env does not carry the legacy administrator URL"
rpw2="$(env_value "$K/admin.env" SAILS_RUNTIME_PASSWORD)"; mpw2="$(env_value "$K/admin.env" SAILS_MIGRATOR_PASSWORD)"
grep -q "^DATABASE_URL=postgresql://sails_runtime:${rpw2}@" "$K/db.env.next" || fail "db.env.next is not the runtime credential"
grep -q "^MIGRATION_DATABASE_URL=postgresql://sails_migrator:${mpw2}@" "$K/migrate.env" || fail "migrate.env is not the migrator credential"
[ ! -e "$K/.roles.lock" ] || fail "staging left the lock"
staged="$(snap "$K")"
legacy_roles_stage "$K" || fail "a second staging failed"
[ "$staged" = "$(snap "$K")" ] || fail "a second staging changed files"
pass "stage: db.env untouched, admin/migrate/db.env.next created from the passwords, a second stage is a no-op"

legacy_roles_commit "$K" || fail "commit failed"
grep -q "^DATABASE_URL=postgresql://sails_runtime:${rpw2}@" "$K/db.env" || fail "db.env is not the runtime credential after the commit"
[ "$before_db" = "$(cksum <"$K/db.env.pre-roles")" ] || fail "the legacy file was not kept byte for byte as db.env.pre-roles"
[ ! -e "$K/db.env.next" ] || fail "db.env.next is still there"
[ "$(credential_state "$K")" = new ] || fail "the state is not new after the commit"
done_state="$(snap "$K")"
legacy_roles_commit "$K" || fail "a second commit failed"
[ "$done_state" = "$(snap "$K")" ] || fail "a second commit changed files"
pass "commit: db.env = runtime credential, legacy kept as db.env.pre-roles, second commit is a no-op"

# C-K4: an existing db.env.pre-roles that is NOT the current db.env must stop the swap (it would destroy the only copy of the administrator credential).
P="$WORK/k4p"; mk_legacy "$P"; legacy_roles_stage "$P"
echo "SOMETHING=else" >"$P/db.env.pre-roles"
p_before="$(snap "$P")"
if ( legacy_roles_commit "$P" ) >"$WORK/out" 2>&1; then fail "commit replaced db.env although db.env.pre-roles held other content"; fi
grep -q "is NOT the current db.env" "$WORK/out" || fail "wrong STOP message: $(cat "$WORK/out")"
[ "$p_before" = "$(snap "$P")" ] || fail "the STOP changed files"
[ "$(credential_state "$P")" = legacy ] || fail "db.env is no longer the legacy credential after the STOP"
Q="$WORK/k4q"; mk_legacy "$Q"; legacy_roles_stage "$Q"; cp "$Q/db.env" "$Q/db.env.pre-roles"
legacy_roles_commit "$Q" || fail "a retry whose db.env.pre-roles is byte-identical to db.env failed"
[ "$(credential_state "$Q")" = new ] || fail "the retry did not complete the swap"
pass "an existing db.env.pre-roles is accepted only if identical to the legacy db.env (else STOP, nothing changed)"

K2d="$WORK/k4b"; mk_legacy "$K2d"
if ( legacy_roles_commit "$K2d" ) >"$WORK/out" 2>&1; then fail "commit without a staged credential succeeded"; fi
grep -q "not staged" "$WORK/out" || fail "wrong STOP message: $(cat "$WORK/out")"
pass "commit without staging is a STOP"

echo "PASS: self-host credential creation (K3)"
