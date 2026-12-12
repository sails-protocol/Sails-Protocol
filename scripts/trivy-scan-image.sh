#!/usr/bin/env bash
# Scans the server and migration images with the Trivy build pinned in security/trivy-scanner.json
# (image + digest) and hands the JSON reports to scripts/trivy-image-gate.js, which applies the
# severity policy (security/trivy-gate.json, or the reviewed file TRIVY_GATE_CONFIG names) and the formal exceptions (security/trivy-exceptions.json).
#
#   scripts/trivy-scan-image.sh <server-image> <migrate-image> [out-dir]
#
# Everything lands in out-dir (default trivy-report/): trivy-<image>.json, trivy-version-<image>.txt
# (scanner + vulnerability-DB versions), image-id-<image>.txt, files-<image>.txt (file listing of the exact
# image), trivy-gate-report.md, trivy-gate-summary.json.
# Exit status is the gate's: 0 pass (or observe mode), 1 blocking findings in enforce mode, 2 the gate
# could not run. Needs docker; reads the images from the local daemon, pushes and uploads nothing.
set -euo pipefail

server_image="${1:?usage: trivy-scan-image.sh <server-image> <migrate-image> [out-dir]}"
migrate_image="${2:?usage: trivy-scan-image.sh <server-image> <migrate-image> [out-dir]}"
out="${3:-trivy-report}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

scanner="$(node -e "const s=require('./security/trivy-scanner.json');process.stdout.write(s.image+'@'+s.digest)")"
cache="${TRIVY_CACHE_DIR:-$HOME/.cache/trivy}"
mkdir -p "$cache"

scan() { # <name> <image>
  local name="$1" image="$2"
  docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$cache:/root/.cache/trivy" \
    -v "$out:/out" \
    "$scanner" image --quiet --scanners vuln --severity CRITICAL,HIGH,MEDIUM,LOW,UNKNOWN \
    --format json --output "/out/trivy-$name.json" "$image"
  docker run --rm -v "$cache:/root/.cache/trivy" "$scanner" version > "$out/trivy-version-$name.txt"
  test -s "$out/trivy-$name.json" || { echo "Trivy produced no report for $name" >&2; exit 2; }
  # Software bill of materials (CycloneDX) of what the image actually contains, from the same scanner and image. It lists
  # components; it says nothing about their safety (that is the report above) and it is not signed (no cosign yet).
  docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$cache:/root/.cache/trivy" \
    -v "$out:/out" \
    "$scanner" image --quiet --format cyclonedx --output "/out/sbom-$name.cdx.json" "$image"
  test -s "$out/sbom-$name.cdx.json" || { echo "Trivy produced no SBOM for $name" >&2; exit 2; }
}

identify() { # <name> <image>: the ImageID the gate binds exceptions to (C1) and the file listing that proves absences (C2)
  local name="$1" image="$2" cid
  docker image inspect --format '{{.Id}}' "$image" > "$out/image-id-$name.txt"
  grep -Eq '^sha256:[0-9a-f]{64}$' "$out/image-id-$name.txt" || { echo "no ImageID for $name" >&2; exit 2; }
  # docker export works for every image, including distroless ones without a shell; nothing in the image runs.
  cid="$(docker create "$image")"
  docker export "$cid" | tar -t | LC_ALL=C sort > "$out/files-$name.txt"
  docker rm "$cid" > /dev/null
  test -s "$out/files-$name.txt" || { echo "empty file listing for $name" >&2; exit 2; }
}

scan server "$server_image"
scan migrate "$migrate_image"
identify server "$server_image"
identify migrate "$migrate_image"

node scripts/trivy-image-gate.js --out "$out" \
  --scan "server=$out/trivy-server.json" --scan "migrate=$out/trivy-migrate.json" \
  --image-id "server=$(cat "$out/image-id-server.txt")" --image-id "migrate=$(cat "$out/image-id-migrate.txt")" \
  --listing "server=$out/files-server.txt" --listing "migrate=$out/files-migrate.txt" \
  --version-file "$out/trivy-version-server.txt" --version-file "$out/trivy-version-migrate.txt" \
  ${TRIVY_GATE_CONFIG:+--config "$TRIVY_GATE_CONFIG"}
