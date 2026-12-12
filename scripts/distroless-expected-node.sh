#!/usr/bin/env bash
# Prints the EXACT Node version expected for the distroless image under test, on stdout, or fails (DEP-022 / CTO 31, amendment 02, option (c)).
# Usage: scripts/distroless-expected-node.sh <node-base.pin> <distroless-Dockerfile> <tested-image>
#
# It never runs the tested image or any container: only `docker pull <base>@sha256:...` and `docker image inspect` (metadata). The version it
# prints comes from the reviewed pin file, NEVER from the image under test. The exact comparison with process.version stays in
# scripts/runtime-image-checks.js. Diagnostics go to stderr; stdout is the version only.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; exit 1; }
[ "$#" -eq 3 ] || fail "usage: distroless-expected-node.sh <node-base.pin> <distroless-Dockerfile> <tested-image>"
pin="$1"; dockerfile="$2"; image="$3"

# 1. The expected Node must be determinable. No default, no fallback.
[ -f "$pin" ] || fail "expected Node is not determinable: pin file '$pin' is missing"
[ -f "$dockerfile" ] || fail "expected Node is not determinable: '$dockerfile' is missing"
bad="$(grep -vE '^[[:space:]]*(#.*)?$|^(base|node)=' "$pin" || true)"
[ -z "$bad" ] || fail "expected Node is not determinable: unexpected line(s) in $pin: $bad"
[ "$(grep -c '^base=' "$pin")" -eq 1 ] || fail "expected Node is not determinable: $pin needs exactly one base= line"
[ "$(grep -c '^node=' "$pin")" -eq 1 ] || fail "expected Node is not determinable: $pin needs exactly one node= line"
base="$(sed -n 's/^base=//p' "$pin" | tr -d '\r')"
node="$(sed -n 's/^node=//p' "$pin" | tr -d '\r')"
printf '%s' "$base" | grep -Eq '^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$' || fail "expected Node is not determinable: base= is not name@sha256:<64 hex>: '$base'"
printf '%s' "$node" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "expected Node is not determinable: node= is not an exact X.Y.Z: '$node'"

# 2. The pin refers to the base the Dockerfile really builds on (same digest, character for character).
[ "$(grep -c '^ARG DISTROLESS=' "$dockerfile")" -eq 1 ] || fail "$dockerfile needs exactly one 'ARG DISTROLESS=' line"
dockerfile_base="$(sed -n 's/^ARG DISTROLESS=//p' "$dockerfile" | tr -d '\r')"
[ "$dockerfile_base" = "$base" ] || fail "the pin does not match the Dockerfile base: pin '$base' vs Dockerfile '$dockerfile_base'"

# 3. The tested image is built on exactly that base. Pull BY DIGEST (never a tag); a failed pull fails the check (no silent cache).
docker pull --quiet "$base" >/dev/null || fail "could not pull the pinned base by digest: $base"
repo_digests="$(docker image inspect "$base" --format '{{range .RepoDigests}}{{println .}}{{end}}')"
printf '%s\n' "$repo_digests" | grep -qxF "$base" || fail "the pulled base does not report the pinned digest: $base"
# "docker image inspect --format" ends its output with one extra newline, so a naive line count is off by one and the prefix test can never pass:
# drop empty lines, and require every remaining line to be a layer digest (DiffID).
base_layers="$(mktemp)"; image_layers="$(mktemp)"
trap 'rm -f "$base_layers" "$image_layers"' EXIT
layers() { docker image inspect "$1" --format '{{range .RootFS.Layers}}{{println .}}{{end}}' | sed '/^[[:space:]]*$/d'; }
layers "$base" > "$base_layers"
layers "$image" > "$image_layers"
for f in "$base_layers" "$image_layers"; do
  ! grep -vqE '^sha256:[0-9a-f]{64}$' "$f" || fail "a layer list contains a line that is not a sha256 digest (the layer comparison would be unreliable)"
done
n="$(wc -l < "$base_layers")"
[ "$n" -ge 1 ] || fail "the pinned base reports no layers"
if ! head -n "$n" "$image_layers" | diff -q - "$base_layers" >/dev/null; then
  { echo "--- layers of the pinned base ($n)"; cat "$base_layers"; echo "--- layers of the tested image ($(wc -l < "$image_layers"))"; cat "$image_layers"; } >&2
  fail "the tested image '$image' is not built on the pinned base $base (its first $n layers differ)"
fi
echo "tested image '$image' is built on the pinned base: its first $n layers are the base's $n layers" >&2

# 4. If the base DECLARES its Node version in its own metadata, the attested node= must equal it. Metadata only; nothing is executed.
declared="$(docker image inspect "$base" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^NODE_VERSION=//p' | head -n1 | tr -d '\r')"
if [ -n "$declared" ]; then
  [ "$declared" = "$node" ] || fail "the pin says node=$node but the base declares NODE_VERSION=$declared"
  echo "base metadata declares NODE_VERSION=$declared, equal to the pin" >&2
else
  echo "base declares no NODE_VERSION in its metadata: the reference is the pin plus the digest; the exact process.version comparison is the backstop" >&2
fi
echo "expected Node $node (pin $pin, base $base, tested image $image)" >&2
printf '%s\n' "$node"
