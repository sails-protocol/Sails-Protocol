/**
 * Sentinel for the Gen-2 Taproot escrow type (MULTISIG_TAPROOT). Generic code that branches on escrow type was written
 * when MULTISIG meant P2WSH; a new value must never be treated as P2WSH by a generic branch. Two frozen facts:
 *
 * 1. Every place in src/ that names the MULTISIG type (string literal, or a map/set key) is counted per file. A change
 *    to this table means a branch was added or removed: review whether MULTISIG_TAPROOT needs its own branch or a
 *    refusal there, then update the table.
 * 2. MULTISIG_TAPROOT itself appears only in the listed files. Wiring it anywhere else is a reviewed change.
 *
 * Behaviour (refused at creation, no dispatch, no fee policy, production-ineligible) is in escrowProviderWiring.test.ts.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.join(__dirname, '..', 'src')

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })
}

function codeLines(file: string): string[] {
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => !l.startsWith('//') && !l.startsWith('*'))
}

function countPerFile(pattern: RegExp): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of files(SRC)) {
    const n = codeLines(f).reduce((acc, l) => acc + (l.match(pattern) ?? []).length, 0)
    if (n) out[path.relative(SRC, f).split(path.sep).join('/')] = n
  }
  return out
}

describe("gen-2 Taproot escrow type sentinel", () => {
  it("every place that names the MULTISIG type is the reviewed set", () => {
    expect(countPerFile(/['"]MULTISIG['"]|^\s*MULTISIG\s*:/g)).toEqual({
      'common/settlement-provider-registry.ts': 1,
      'common/types/trade.ts': 1,
      'modules/open-p2p/commitment-terms.ts': 4,
      'modules/open-settlement/arbitration-policy.ts': 1,
      'modules/open-settlement/capability-profile.ts': 1,
      'modules/open-settlement/dispute-correspondence.ts': 1,
      'modules/open-settlement/dispute-dispatch-recovery.ts': 2,
      'modules/open-settlement/dispute-dispatch.ts': 2,
      'modules/open-settlement/dispute-pending-reconciliation.ts': 1,
      'modules/open-settlement/dispute.service.ts': 1,
      'modules/open-settlement/escrow-pending-tx.ts': 12,
      'modules/open-settlement/escrow-funding-evidence.service.ts': 1, // DEPOSIT_RECORDING_TYPES, Gen-1 and Gen-2 alike
      'modules/open-settlement/escrow-providers.ts': 7,
      'modules/open-settlement/escrow-settlement-reconciliation.service.ts': 6, // +2: the interrupted-lock sweep reads Gen-1 here and Gen-2 through its own reader
      'modules/open-settlement/escrow.service.ts': 2,
      'modules/open-settlement/fee-activation-readiness.ts': 2,
      'modules/open-settlement/gen1-creation.ts': 1, // new Gen-1 creation closed by code
      'modules/open-settlement/fee-statement.service.ts': 1,
      'modules/open-settlement/multisig-fee-confirmation-job.ts': 1,
      'modules/open-settlement/multisig-fee-reorg-sweep.ts': 1,
      'modules/open-settlement/multisig-funding-reorg-sweep.ts': 1,
      'modules/open-settlement/multisig-release-reorg-sweep.ts': 1,
      'modules/open-settlement/multisig.provider.ts': 1,
      'modules/open-settlement/party-absence-signals.service.ts': 1,
      'modules/open-settlement/payout-destination-records.ts': 1,
      'modules/open-settlement/role-check.ts': 2, // read-only list of open escrows: Gen-1 by its script's arbiter, Gen-2 by its pair's operators
      'modules/open-settlement/settlement-confirmations.ts': 1,
      'modules/open-settlement/unilateral-revocation.ts': 2, // when one party may cancel: Gen-1 reads its deposit address here, Gen-2 its policy's
    })
  })

  it("only gen2-btc.ts imports the SDK's Gen-2 code (one door to one implementation)", () => {
    const importers = files(SRC)
      .filter((f) => /from\s*['"][^'"]*(sails-sdk\/src\/(workspace-bitcoin|modules\/gen2-)|\/gen2-(escrow|spend|signer)['"])/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f).split(path.sep).join('/'))
    expect(importers).toEqual(['modules/open-settlement/gen2-btc.ts'])
  })

  it("MULTISIG_TAPROOT is named only where it is gated, refused or handled on purpose", () => {
    expect(countPerFile(/MULTISIG_TAPROOT/g)).toEqual({
      'common/types/trade.ts': 1,
      'modules/open-p2p/trade-commitment.ts': 1, // PAYMENT_WINDOW_RAILS: new commitments on this rail must be V3 (pure module, shared rule with the SDK)
      'modules/open-settlement/gen2-gate.ts': 1, // GEN2_RAIL: the rail commitment-terms.ts names by constant
      'modules/open-settlement/gen2-escrow.service.ts': 1, // its own escrows only
      'modules/open-settlement/gen1-creation.ts': 1, // the refusal names the open rail; Gen-1 is never switched to it
      'modules/open-settlement/gen2-spend.service.ts': 1, // the node's own close pass reads only its own escrows
      'modules/open-settlement/arbitration-policy.ts': 1, // fixed operator set (in its policy version)
      'modules/open-settlement/escrow.service.ts': 7, // +1 prazos v6: openDispute reads gen2SpendSeen only for a Gen-2 escrow // the create request type; created only when asked for by name and open; payment not confirmable once its spend is recorded; marked only after both payout addresses; skipped on purpose by the legacy expiry sweep
      'modules/open-settlement/settlement.routes.ts': 1, // the create route accepts the name; escrow.service.ts decides whether it may be created
      'modules/open-settlement/escrow-funding-evidence.service.ts': 1, // DEPOSIT_RECORDING_TYPES: its lock only records a deposit
      'modules/open-settlement/escrow-providers.ts': 5, // REAL_ESCROW_TYPES, PRODUCTION_INELIGIBLE_TYPES, the provider that moves nothing, its zero-fee policy
      'modules/open-settlement/settlement-orchestrator.ts': 1, // excluded from auto-settlement
      'modules/open-settlement/unilateral-revocation.ts': 2, // when one party may cancel: its deposit address is the policy's, read before the cancel
      // modules/open-liquidity/offer-capacity-release.ts: no longer named (L5 release disabled pending design: the cancel path reads no deposit address)
      'modules/open-settlement/multisig-release-reorg-sweep.ts': 3, // closed Gen-2 payouts are watched for reorgs; back-in-mempool is flagged for Gen-2, and for a Gen-1 refund (evidence and review); the depth a refund needs before its reserved capacity is asked back (3 for Gen-2, the fee policy's for Gen-1): it only records append-only evidence or declines the give-back, and neither moves funds nor decides a spend
    })
  })
})
