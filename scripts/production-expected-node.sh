#!/usr/bin/env bash
# Prints the EXACT Node version expected of a PRODUCTION image stage, on stdout, or fails (DEP-022 / CTO 31, amendment 03).
# Usage: scripts/production-expected-node.sh <attestation-file> <Dockerfile> <stage> <tested-image>
#
# The version comes from the reviewed attestation (security/node-base-attestation.list) for the digest the stage's base is pinned to, NEVER from the
# image under test. It runs nothing: only `docker pull <ref>@sha256:...` and `docker image inspect` (metadata). The exact comparison with the version the
# container really runs stays in the callers (docker-runtime-test.sh, docker-migrate-test.sh, runtime-image-checks.js). Diagnostics go to stderr;
# stdout is the version only. The attestation is read-only here: nothing writes it.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; exit 1; }
[ "$#" -eq 4 ] || fail "usage: production-expected-node.sh <attestation> <Dockerfile> <stage> <tested-image>"
att="$1"; dockerfile="$2"; stage="$3"; image="$4"
[ -f "$att" ] || fail "expected Node is not determinable: attestation '$att' is missing"
[ -f "$dockerfile" ] || fail "expected Node is not determinable: '$dockerfile' is missing"

# 1. The stage's base: follow `FROM <stage> AS ...` inheritance until the external FROM, which must carry a digest.
stage_ref() { # the first non-flag argument of the FROM line that declares stage $2 in file $1 (empty if none)
  awk -v s="$2" '{ if (toupper($1) != "FROM") next; ref = ""; for (i = 2; i <= NF; i++) { if ($i ~ /^--/) continue; ref = $i; break }
    as = ""; for (j = i + 1; j <= NF; j++) if (toupper($j) == "AS") { as = $(j + 1); break }
    if (tolower(as) == tolower(s)) { print ref; exit } }' "$1" | tr -d '\r'
}
ref="$(stage_ref "$dockerfile" "$stage")"
[ -n "$ref" ] || fail "expected Node is not determinable: stage '$stage' not found in $dockerfile"
depth=0
while inner="$(stage_ref "$dockerfile" "$ref")"; [ -n "$inner" ]; do
  ref="$inner"; depth=$((depth + 1)); [ "$depth" -lt 10 ] || fail "stage inheritance of '$stage' is too deep or circular"
done
printf '%s' "$ref" | grep -Eq '^node(:[^@[:space:]]+)?@sha256:[0-9a-f]{64}$' \
  || fail "expected Node is not determinable: the base of stage '$stage' is '$ref', not node[:tag]@sha256:<64 hex> (no digest, or not the node image)"
digest="${ref##*@sha256:}"
pull_ref="docker.io/library/node@sha256:${digest}"

# 2. The attestation: every entry well formed, no duplicate digest, exactly one entry for this digest.
bad="$(tr -d '\r' < "$att" | grep -vE '^[[:space:]]*(#.*)?$' | grep -vE '^node@sha256:[0-9a-f]{64} [0-9]+\.[0-9]+\.[0-9]+$' || true)"
[ -z "$bad" ] || fail "expected Node is not determinable: malformed attestation line(s) in $att: $bad"
dup="$(tr -d '\r' < "$att" | grep -E '^node@sha256:' | cut -d' ' -f1 | sort | uniq -d)"
[ -z "$dup" ] || fail "expected Node is not determinable: duplicate digest in $att: $dup"
entry="$(tr -d '\r' < "$att" | grep -E "^node@sha256:${digest} " || true)"
[ -n "$entry" ] || fail "expected Node is not determinable: no attestation for digest sha256:${digest} (stage '$stage'); human review required"
attested="${entry##* }"

# 3. The tested image is built on exactly that base: pull BY DIGEST (a failed pull fails), same digest reported, base layers are an exact prefix.
docker pull --quiet "$pull_ref" >/dev/null || fail "could not pull the attested base by digest: $pull_ref"
repo_digests="$(docker image inspect "$pull_ref" --format '{{range .RepoDigests}}{{println .}}{{end}}')"
# Docker reports the official image under its short name (node@sha256:...), not docker.io/library/node@sha256:...: accept either name, but the digest must be EXACTLY the attested one.
printf '%s\n' "$repo_digests" | grep -qxE "(docker\.io/library/)?node@sha256:${digest}" || fail "the pulled base does not report the attested digest: $pull_ref (RepoDigests: $(printf '%s' "$repo_digests" | tr '\n' ' '))"
base_layers="$(mktemp)"; image_layers="$(mktemp)"
trap 'rm -f "$base_layers" "$image_layers"' EXIT
# "docker image inspect --format" ends with one extra newline: drop empty lines, and require every remaining line to be a layer digest.
layers() { docker image inspect "$1" --format '{{range .RootFS.Layers}}{{println .}}{{end}}' | sed '/^[[:space:]]*$/d'; }
layers "$pull_ref" > "$base_layers"
layers "$image" > "$image_layers"
for f in "$base_layers" "$image_layers"; do
  ! grep -vqE '^sha256:[0-9a-f]{64}$' "$f" || fail "a layer list contains a line that is not a sha256 digest (the layer comparison would be unreliable)"
done
n="$(wc -l < "$base_layers")"
[ "$n" -ge 1 ] || fail "the attested base reports no layers"
if ! head -n "$n" "$image_layers" | diff -q - "$base_layers" >/dev/null; then
  { echo "--- layers of the attested base ($n)"; cat "$base_layers"; echo "--- layers of the tested image ($(wc -l < "$image_layers"))"; cat "$image_layers"; } >&2
  fail "the tested image '$image' is not built on the attested base $pull_ref (its first $n layers differ)"
fi

# 4. The base MUST declare its Node version in its metadata and it MUST equal the attestation. No evidence, or a divergence, is a STOP.
declared="$(docker image inspect "$pull_ref" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^NODE_VERSION=//p' | head -n1 | tr -d '\r')"
[ -n "$declared" ] || fail "STOP: the attested base declares no NODE_VERSION in its metadata (no independent evidence); human review required"
[ "$declared" = "$attested" ] || fail "STOP: the attestation says $attested but the base declares NODE_VERSION=$declared; human review required (the attestation is never updated automatically)"

echo "stage '$stage': base sha256:${digest}, tested image '$image' built on it, attested Node $attested equals the base's declared NODE_VERSION" >&2
printf '%s\n' "$attested"
