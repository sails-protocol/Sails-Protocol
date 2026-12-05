#!/bin/bash
# Scratch only (never merged). Unit lane only: the suites mock the explorer, the database and redis.
# A mutant is AS PREDICTED only with rc != 0 AND every predicted test named as failing; a CONTROL only with rc 0.
set -u
SUITES="tests/multisigRecordedAddress.test.ts tests/multisigProvider.test.ts tests/escrowProviderWiring.test.ts tests/multisigFundingReorgSweep.test.ts tests/multisigDustPolicy.test.ts tests/multisigFeeConservation.test.ts tests/multisigOutpointSelection.test.ts tests/multisigFeeBreakEven.test.ts tests/feeOutputsSdkParity.test.ts"
verdict=PASS
named() { grep -F -- "$2" "out-$1.txt" | grep -q "●"; }
report() { # id rc expect(0|fail) [predicted test names...]
  local id=$1 rc=$2 exp=$3; shift 3; local ok=yes
  if [ "$exp" = 0 ]; then [ "$rc" = 0 ] || ok=no; else [ "$rc" != 0 ] || ok=no; for t in "$@"; do named "$id" "$t" || { ok=no; echo "  predicted failing test not found: $t"; }; done; fi
  echo "CASE $id rc=$rc $([ $ok = yes ] && echo 'AS PREDICTED' || echo 'NOT AS PREDICTED')"
  grep -E "^Tests:" "out-$id.txt"; grep -E "^\s+● .* › " "out-$id.txt" | sed 's/^ *//' | sort -u | head -30
  [ $ok = yes ] || { verdict=FAIL; echo "  --- first errors of $id ---"; grep -E -A12 "^\s+● |Test suite failed to run|error TS" "out-$id.txt" | head -120; }
}
revert() { git checkout -- src; git diff --exit-code -- src tests packages >/dev/null || { echo "CASE $1 left changes behind"; verdict=FAIL; git checkout -- src tests packages; }; }
run() { node scripts/test-unit-lane.js --runInBand $SUITES > "out-$1.txt" 2>&1 && echo 0 || echo $?; }

# Type check of the candidate itself (no local toolchain): rc 0 required.
npx tsc --noEmit > out-TSC.txt 2>&1 && tsc_rc=0 || tsc_rc=$?
echo "CASE TSC rc=$tsc_rc $([ $tsc_rc = 0 ] && echo 'AS PREDICTED' || echo 'NOT AS PREDICTED')"; [ $tsc_rc = 0 ] || { verdict=FAIL; head -60 out-TSC.txt; }

rc=$(run CONTROL); report CONTROL "$rc" 0
for s in $SUITES; do grep -qF "$s" out-CONTROL.txt || { echo "CONTROL did not run $s"; verdict=FAIL; }; done

A="an absent recorded address refuses before any explorer call"
D="a recorded address the keys do not derive refuses before any explorer call"
REC="a round on the recorded funding whose escrow keys no longer derive the recorded address is an ANOMALY"
declare -A want=(
  [R1]="lockFunds: $D|buildUnsignedRelease: $D|rescanFunding, recorded outpoint: $D|$REC"
  [R2]="lockFunds: $A|buildUnsignedSplit: $A|rescanFunding, replacement scan: $A"
  [R3]="lockFunds: $A|lockFunds: $D|rescanFunding, replacement scan: $D"
  [R4]="rescanFunding, recorded outpoint: $A|rescanFunding, recorded outpoint: $D"
  [R5]="buildUnsignedRelease: $D|buildUnsignedRefund: $D|buildUnsignedSplit: $D"
  [R6]="$REC"
  [R7]="a lock that reports another deposit address than the recorded one records nothing and reverts the claim"
  [R8]="rescans with the escrow's recorded deposit address, which the provider checks against its keys"
)
for id in R1 R2 R3 R4 R5 R6 R7 R8; do
  node scratch-dep086-mut/mutate.js "$id" || { echo "CASE $id NOT AS PREDICTED (mutation not applied)"; verdict=FAIL; continue; }
  if git diff --quiet -- src; then echo "CASE $id NOT AS PREDICTED (empty diff after mutation)"; verdict=FAIL; continue; fi
  git diff --stat -- src
  rc=$(run "$id")
  IFS='|' read -r -a names <<< "${want[$id]}"
  report "$id" "$rc" fail "${names[@]}"; revert "$id"
done

echo "DEP086 RECORDED ADDRESS MUTANTS: $verdict"
[ "$verdict" = PASS ]
