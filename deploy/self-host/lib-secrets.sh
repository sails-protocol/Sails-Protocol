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
    env_value "$dir/migrate.env" MIGRATION_DATABASE_URL >/dev/null || exit 1
  fi
  if ! printf 'DATABASE_URL=postgresql://sails_runtime:%s@postgres:5432/sails\n' "$rpw" | secret_publish "$dir/db.env"; then
    env_value "$dir/db.env" DATABASE_URL >/dev/null || exit 1
  fi
}
