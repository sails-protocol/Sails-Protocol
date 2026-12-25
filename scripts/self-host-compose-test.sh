#!/usr/bin/env bash
# scripts/self-host-compose-test.sh — DEP-022 work B (K1): what the kit compose file lets each service read. Needs the Docker
# Compose plugin only (it renders the file; it starts nothing).
#
# Usage: bash scripts/self-host-compose-test.sh        (from the repo root)
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }
mkdir -p "$WORK/secrets"
# Compose inlines env_file into `environment`, so each file carries a marker key to tell which file a service read.
for f in postgres_password seaweedfs.env seaweedfs.next.env; do echo "X=1" >"$WORK/secrets/$f"; done
echo "MARK_ADMIN=1" >"$WORK/secrets/admin.env"; echo "MARK_MIGRATE=1" >"$WORK/secrets/migrate.env"
echo "MARK_DB=1" >"$WORK/secrets/db.env"; echo "MARK_SERVER=1" >"$WORK/secrets/server.env"
export SAILS_HOME_HOST="$WORK" SAILS_SERVER_IMAGE=s:t SAILS_MIGRATE_IMAGE=m:t
COMPOSE=(docker compose -f deploy/self-host/compose.yml)
render() { "${COMPOSE[@]}" "$@" config --format json; }

default_services="$("${COMPOSE[@]}" config --services | sort | tr '\n' ' ')"
case "$default_services" in *bootstrap*|*migrate*) fail "a plain compose run would start a job container: ${default_services}" ;; esac
pass "default profile starts no job: ${default_services}"

jobs_services="$("${COMPOSE[@]}" --profile jobs config --services | sort | tr '\n' ' ')"
case "$jobs_services" in *bootstrap*migrate*) ;; *) fail "profile jobs does not carry bootstrap and migrate: ${jobs_services}" ;; esac

json="$(render --profile jobs)"
files_of() { printf '%s' "$json" | node -e 'const c=JSON.parse(require("fs").readFileSync(0));const s=c.services[process.argv[1]];console.log(Object.keys(s.environment||{}).filter(k=>k.startsWith("MARK_")).join(" "))' "$1"; }
for svc in server postgres redis; do
  case "$(files_of "$svc")" in *MARK_ADMIN*|*MARK_MIGRATE*) fail "service $svc references admin.env or migrate.env" ;; esac
done
printf '%s' "$json" | node -e '
const c=JSON.parse(require("fs").readFileSync(0));
const dep=Object.keys(c.services.server.depends_on||{});
if(dep.some(d=>d==="bootstrap"||d==="migrate")){console.error("server depends on a job");process.exit(1)}' || fail "the server depends on a job service"
[ "$(files_of server)" = "MARK_DB MARK_SERVER" ] || fail "server must read db.env and server.env: $(files_of server)"
[ "$(files_of bootstrap)" = "MARK_ADMIN" ] || fail "bootstrap must read only admin.env: $(files_of bootstrap)"
[ "$(files_of migrate)" = "MARK_MIGRATE" ] || fail "migrate must read only migrate.env: $(files_of migrate)"
pass "server reads only db.env+server.env; bootstrap only admin.env; migrate only migrate.env; server depends on no job"

ep() { printf '%s' "$1" | node -e 'const c=JSON.parse(require("fs").readFileSync(0));console.log(c.services.bootstrap.entrypoint.join(" "))'; }
[ "$(ep "$json")" = "node scripts/db/bootstrap-roles.js" ] || fail "debian bootstrap entrypoint: $(ep "$json")"
dj="$(MSYS2_ENV_CONV_EXCL=SAILS_IMAGE_NODE SAILS_IMAGE_NODE=/nodejs/bin/node render --profile jobs)"
[ "$(ep "$dj")" = "/nodejs/bin/node scripts/db/bootstrap-roles.js" ] || fail "distroless bootstrap entrypoint: $(ep "$dj")"
printf '%s' "$json" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0)).services.bootstrap.environment.PGOPTIONS==="-c search_path=pg_catalog,pg_temp"?0:1)' || fail "bootstrap must connect with a fixed search_path"
pass "bootstrap runs node scripts/db/bootstrap-roles.js (node path from SAILS_IMAGE_NODE)"

dro="$(docker compose -f deploy/self-host/compose.yml -f deploy/self-host/compose.distroless.yml --profile jobs config --format json | node -e 'const c=JSON.parse(require("fs").readFileSync(0));console.log(["server","migrate","bootstrap"].map(s=>c.services[s].read_only===true).join())')"
[ "$dro" = "true,true,true" ] || fail "distroless override: read_only is not set on server, migrate and bootstrap ($dro)"
pass "distroless override: read-only rootfs on server, migrate and bootstrap"
echo "PASS: self-host compose roles (K1)"
