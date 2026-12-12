# deploy/self-host/lib-secrets.sh — sourced by sails-node (and by scripts/self-host-secrets-test.sh).
#
# DEP-022 work B, K3: database credentials are created ONLY IF ABSENT, atomically, and never regenerated over an existing
# file (regenerating a password the database already holds would lock the operator out of their own data).
#
#   admin.env    ADMIN_DATABASE_URL + the two role passwords. Read ONLY by the one-shot bootstrap job (compose profile "jobs").
#   migrate.env  MIGRATION_DATABASE_URL (sails_migrator). Read only by the migration job.
#   db.env       DATABASE_URL (sails_runtime). The only database file the server reads.
#
# Passwords travel through files, shell builtins and env_file only: never argv, never a compose file, never a log.

_sec_die() { echo "sails-node: $*" >&2; exit 1; }

# 48 hex characters from the kernel CSPRNG (URL-safe: they go into a connection string).
secret_generate() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# secret_publish DEST < content — writes DEST only if it does not exist. The content goes to a 0600 temporary file in
# the same directory and is published with `ln`, which fails if DEST exists: atomic, and a concurrent creator can never
# be overwritten (`mv -n` is not used: it is not atomic against an existing target on every platform).
# Returns 0 when it created DEST, 1 when DEST already existed (left untouched).
secret_publish() {
  local dest="$1" tmp
  tmp="$(umask 077; mktemp "$dest.tmp.XXXXXX")" || _sec_die "cannot create a temporary file next to $dest"
  cat >"$tmp"
  chmod 600 "$tmp"
  if ln "$tmp" "$dest" 2>/dev/null; then rm -f "$tmp"; return 0; fi
  rm -f "$tmp"
  [ -e "$dest" ] || _sec_die "cannot publish $dest"
  return 1
}

# env_value FILE KEY — the value of KEY, which must appear exactly once and be non-empty; anything else is a STOP.
env_value() {
  local file="$1" key="$2" n val
  n="$(grep -c "^${key}=" "$file" || true)"
  [ "$n" = 1 ] || _sec_die "$file: $key must appear exactly once (found $n); fix or restore the file, it is NOT regenerated"
  val="$(sed -n "s/^${key}=//p" "$file")"
  val="${val%$'\r'}"
  [ -n "$val" ] || _sec_die "$file: $key is empty; fix or restore the file, it is NOT regenerated"
  printf '%s' "$val"
}

# ensure_role_credentials SECRETS_DIR ADMIN_URL — creates admin.env, migrate.env and db.env where absent. An existing file
# is validated (every key present once and non-empty) and kept. Takes a lock so two runs cannot interleave.
ensure_role_credentials() {
  local dir="$1" lock="$1/.roles.lock" rc=0
  mkdir -p "$dir"
  mkdir "$lock" 2>/dev/null || _sec_die "another sails-node run holds $lock (remove it only if no run is active)"
  # A subshell, so that a STOP (exit) inside still releases the lock below. Every check inside ends in `|| exit 1`:
  # this runs under `||`, where `set -e` does not apply.
  ( _ensure_role_credentials_locked "$@" ) || rc=$?
  rmdir "$lock" 2>/dev/null || true
  return "$rc"
}

_ensure_role_credentials_locked() {
  local dir="$1" admin_url="$2" mpw rpw
  if [ ! -e "$dir/admin.env" ]; then
    mpw="$(secret_generate)"; rpw="$(secret_generate)"
    printf 'ADMIN_DATABASE_URL=%s\nSAILS_MIGRATOR_PASSWORD=%s\nSAILS_RUNTIME_PASSWORD=%s\n' "$admin_url" "$mpw" "$rpw" | secret_publish "$dir/admin.env" || true
  fi
  env_value "$dir/admin.env" ADMIN_DATABASE_URL >/dev/null || exit 1
  mpw="$(env_value "$dir/admin.env" SAILS_MIGRATOR_PASSWORD)" || exit 1
  rpw="$(env_value "$dir/admin.env" SAILS_RUNTIME_PASSWORD)" || exit 1
  if ! printf 'MIGRATION_DATABASE_URL=postgresql://sails_migrator:%s@postgres:5432/sails\n' "$mpw" | secret_publish "$dir/migrate.env"; then
    # An existing file is kept only if it really is the credential of its role: a legacy db.env naming the administrator `sails`,
    # next to a new admin.env, must not pass as "valid and kept" (the server would then run as the superuser).
    [ "$(env_url_user "$dir/migrate.env" MIGRATION_DATABASE_URL)" = sails_migrator ] || _sec_die "$dir/migrate.env does not name sails_migrator: it is NOT touched; fix or restore it"
  fi
  if ! printf 'DATABASE_URL=postgresql://sails_runtime:%s@postgres:5432/sails\n' "$rpw" | secret_publish "$dir/db.env"; then
    [ "$(env_url_user "$dir/db.env" DATABASE_URL)" = sails_runtime ] || _sec_die "$dir/db.env does not name sails_runtime (a legacy installation is upgraded by 'sails-node update'): it is NOT touched"
  fi
}

# ---- K4: upgrade of an installation created before the separate database roles ----------------------------------------------
# Such an installation has db.env = DATABASE_URL as the administrator `sails` (the PostgreSQL superuser), used by migrate and server.
# The upgrade STAGES the new credentials (admin.env, migrate.env, db.env.next) without touching db.env, so a failed update still
# restarts the previous server with the credential it knows; only after the roles exist and the migrations are confirmed does
# legacy_roles_commit swap db.env.next into place (atomic rename), keeping the old file as db.env.pre-roles.

# env_url_user FILE KEY — the user of a postgresql://USER:PASSWORD@host/db value.
env_url_user() {
  local v; v="$(env_value "$1" "$2")" || exit 1
  case "$v" in postgresql://?*:*@*) ;; *) _sec_die "$1: $2 is not a postgresql://USER:PASSWORD@HOST/DB URL" ;; esac
  v="${v#postgresql://}"; printf '%s' "${v%%:*}"
}

# credential_state DIR — prints one of: new (db.env names sails_runtime), legacy (names the administrator `sails`), none (no db.env).
# Any other user is a STOP: it is neither of ours and is never rewritten.
credential_state() {
  [ -e "$1/db.env" ] || { printf none; return 0; }
  local u; u="$(env_url_user "$1/db.env" DATABASE_URL)" || exit 1
  case "$u" in sails_runtime) printf new ;; sails) printf legacy ;; *) _sec_die "$1/db.env names the database user '$u', which is neither sails_runtime nor the legacy administrator sails: it is NOT touched; fix or restore it" ;; esac
}

# legacy_roles_stage DIR — the caller has ALREADY proved, against the running database, that the user of db.env is a superuser.
legacy_roles_stage() {
  local dir="$1" lock="$1/.roles.lock" rc=0
  mkdir "$lock" 2>/dev/null || _sec_die "another sails-node run holds $lock (remove it only if no run is active)"
  ( _legacy_roles_stage_locked "$dir" ) || rc=$?
  rmdir "$lock" 2>/dev/null || true
  return "$rc"
}

_legacy_roles_stage_locked() {
  local dir="$1" legacy mpw rpw
  [ "$(credential_state "$dir")" = legacy ] || _sec_die "$dir/db.env is not a legacy administrator credential"
  legacy="$(env_value "$dir/db.env" DATABASE_URL)" || exit 1
  if [ ! -e "$dir/admin.env" ]; then
    mpw="$(secret_generate)"; rpw="$(secret_generate)"
    printf 'ADMIN_DATABASE_URL=%s\nSAILS_MIGRATOR_PASSWORD=%s\nSAILS_RUNTIME_PASSWORD=%s\n' "$legacy" "$mpw" "$rpw" | secret_publish "$dir/admin.env" || true
  fi
  env_value "$dir/admin.env" ADMIN_DATABASE_URL >/dev/null || exit 1
  mpw="$(env_value "$dir/admin.env" SAILS_MIGRATOR_PASSWORD)" || exit 1
  rpw="$(env_value "$dir/admin.env" SAILS_RUNTIME_PASSWORD)" || exit 1
  if ! printf 'MIGRATION_DATABASE_URL=postgresql://sails_migrator:%s@postgres:5432/sails\n' "$mpw" | secret_publish "$dir/migrate.env"; then
    [ "$(env_url_user "$dir/migrate.env" MIGRATION_DATABASE_URL)" = sails_migrator ] || _sec_die "$dir/migrate.env does not name sails_migrator: it is NOT touched; fix or restore it"
  fi
  if ! printf 'DATABASE_URL=postgresql://sails_runtime:%s@postgres:5432/sails\n' "$rpw" | secret_publish "$dir/db.env.next"; then
    [ "$(env_url_user "$dir/db.env.next" DATABASE_URL)" = sails_runtime ] || _sec_die "$dir/db.env.next does not name sails_runtime: it is NOT touched; fix or remove it"
  fi
}

# legacy_roles_commit DIR — after the roles exist and the migrations are confirmed: db.env.next becomes db.env (atomic rename); the
# legacy file is kept once as db.env.pre-roles. A no-op when db.env already names sails_runtime.
legacy_roles_commit() {
  local dir="$1"
  [ "$(credential_state "$dir")" = legacy ] || return 0
  [ -e "$dir/db.env.next" ] || _sec_die "$dir/db.env.next is missing: the upgrade was not staged"
  [ "$(env_url_user "$dir/db.env.next" DATABASE_URL)" = sails_runtime ] || _sec_die "$dir/db.env.next does not name sails_runtime"
  # An existing db.env.pre-roles is accepted ONLY if it is byte for byte the legacy db.env (a retry of this very step). Any other content
  # would make the swap below destroy the only copy of the administrator credential: STOP, both files untouched.
  if ! ln "$dir/db.env" "$dir/db.env.pre-roles" 2>/dev/null; then
    [ -e "$dir/db.env.pre-roles" ] || _sec_die "cannot keep the legacy db.env as db.env.pre-roles"
    cmp -s "$dir/db.env" "$dir/db.env.pre-roles" || _sec_die "$dir/db.env.pre-roles already exists and is NOT the current db.env: db.env is NOT replaced; move or inspect that file, then run update again"
  fi
  mv -f "$dir/db.env.next" "$dir/db.env"
}
