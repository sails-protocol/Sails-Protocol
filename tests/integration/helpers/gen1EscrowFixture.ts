/**
 * TEST-ONLY: it lives under tests/ and is never imported by src/.
 *
 * An existing Gen-1 (MULTISIG) escrow, for suites that test what happens AFTER creation (keys, funding, signing
 * rounds, disputes, recovery). New Gen-1 creation is closed by code (gen1-creation.ts), so the row is stored the way
 * createEscrow() stores it: the trade's COMMITTED pair locked first, the same committed fee snapshot, the same
 * repository insert in that transaction. It never goes through resolveEscrowType(): creation itself, and its refusal,
 * are proven in the creation suites.
 *
 * shortcut: this mirrors createEscrow()'s storage steps (pair lock, committed snapshot, repository insert); when
 * createEscrow() changes how it stores an escrow, update this fixture in the same change.
 */

export async function insertGen1Escrow(
  prisma: any,
  input: { tradeId: string; lockedAmount: string; asset?: string; network?: string; timelockHours?: number },
) {
  // Loaded on call, never at import: the suites set their environment (MOCK_ESCROW, seeds) before src/config is first read.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { lockPairForEffect } = require('../../../src/modules/open-p2p/commitment-pair.service')
  const { escrowRepository } = require('../../../src/modules/open-settlement/escrow-repository')
  const { escrowFeeSnapshotService } = require('../../../src/modules/open-settlement/escrow-fee-snapshot.service')
  const { payoutRecordsOptional } = require('../../../src/modules/open-settlement/payout-destination-records')
  const { config } = require('../../../src/config')
  /* eslint-enable @typescript-eslint/no-var-requires */
  const trade = await prisma.trade.findUniqueOrThrow({ where: { id: input.tradeId }, select: { tradeIntentId: true } })
  if (!trade.tradeIntentId) throw new Error('insertGen1Escrow: the trade has no commitment anchor')
  return prisma.$transaction(async (tx: any) => {
    const { row, readiness } = await lockPairForEffect(tx, { anchorRef: trade.tradeIntentId })
    if (!row || !readiness.ok) throw new Error(`insertGen1Escrow: the trade has no executable commitment pair (${readiness.ok ? 'none' : readiness.code})`)
    if (row.rail !== 'MULTISIG') throw new Error(`insertGen1Escrow: the committed pair is on ${row.rail}, not MULTISIG`)
    const feeSnapshot = await escrowFeeSnapshotService.computeCommittedSnapshotFields('MULTISIG', input.lockedAmount, row.feePolicyVersionId, tx)
    return escrowRepository.create({
      tradeId: input.tradeId,
      type: 'MULTISIG',
      lockedAmount: input.lockedAmount,
      asset: (input.asset ?? 'BTC') as any,
      network: input.network,
      timelockHours: input.timelockHours ?? config.trade.defaultTimelockHours,
      commitmentPairId: row.id,
      ...(payoutRecordsOptional() ? { payoutRecordsRequired: false } : {}),
      ...(feeSnapshot ? { feeSnapshot } : {}),
    }, tx)
  })
}
