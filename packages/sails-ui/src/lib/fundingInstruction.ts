/**
 * View-model for FundingInstructionCard and the recorded-funding rows of
 * TradeSpecs. Pure; its only SDK runtime use is the exact sats arithmetic
 * (btcToSats, computeProtocolFeeSatsExact).
 *
 * There is no FundingState/FundingInstruction product contract, so this
 * only restates what the MULTISIG provider itself enforces at lock time
 * (src/modules/open-settlement/multisig.provider.ts findFundingCandidate /
 * noFundingCandidateError / lockFunds) and only shows fields the Escrow
 * record carries. It never says a deposit was seen, is confirming or is
 * confirmed: the platform does not report that before lock.
 *
 * Amount rule, exactly as the provider checks it:
 * - legacy escrow (no fee-policy snapshot): one confirmed output of AT
 *   LEAST lockedAmount at the address;
 * - fee-policy escrow: one confirmed output of EXACTLY lockedAmount + the
 *   maximum Protocol Fee reserve (Fmax), which is derived from the Escrow's
 *   own snapshot exactly as the provider's requiredFundingSats() does:
 *   Fmax = computeProtocolFeeSatsExact(T, snapshotProtocolFeeRate), or 0 when
 *   the reserve was waived before funding. A rate the SDK cannot parse shows
 *   the total as unavailable (fail-closed), never a guess.
 * Either way the output must reach the server's required confirmation
 * depth, whose number the contract does not expose.
 */
import { btcToSats, computeProtocolFeeSatsExact, type Escrow } from '@satsails/p2p-trading-sdk'
import { t } from '../i18n'

export type FundingEscrow = Pick<Escrow,
  'type' | 'status' | 'asset' | 'lockedAmount' | 'multisigAddr' | 'txLockId' | 'txLockVout' | 'fundedAmount'
  | 'feePolicyVersionId' | 'snapshotProtocolFeeRate' | 'snapshotFeeCollectionWaivedPreFunding'>

export interface FundingFact { label: string; value: string; mono?: boolean; copy?: string }

export interface FundingInstructionView {
  viewer: 'seller' | 'buyer'
  title: string
  facts: FundingFact[]
  requirements: string[]
  note: string
  copyLabel: string
}

export type FundingAmountRule = 'atLeast' | 'exact' | 'exactUnavailable'

// Same predicate as multisig.provider.ts isPolicyAware().
function policyAware(e: FundingEscrow): boolean {
  return !!e.feePolicyVersionId && e.snapshotProtocolFeeRate !== null && e.snapshotProtocolFeeRate !== undefined
}

/**
 * The exact deposit a fee-policy escrow requires, in sats: T + Fmax (provider requiredFundingSats()).
 * null for a legacy escrow (its rule is "at least T") or when the amounts cannot be read exactly.
 */
export function expectedFundingSats(e: FundingEscrow): bigint | null {
  if (!policyAware(e)) return null
  try {
    const locked = btcToSats(e.lockedAmount)
    const reserve = e.snapshotFeeCollectionWaivedPreFunding ? 0n : computeProtocolFeeSatsExact(locked, e.snapshotProtocolFeeRate!)
    return locked + reserve
  } catch {
    return null
  }
}

/** Sats as a plain BTC decimal string, exact (no floating point), trailing zeros trimmed. */
export function satsToBtcString(sats: bigint): string {
  const digits = sats.toString().padStart(9, '0')
  const frac = digits.slice(-8).replace(/0+$/, '')
  return frac ? `${digits.slice(0, -8)}.${frac}` : digits.slice(0, -8)
}

function amountRule(e: FundingEscrow): FundingAmountRule {
  if (!policyAware(e)) return 'atLeast'
  return expectedFundingSats(e) === null ? 'exactUnavailable' : 'exact'
}

/** Network from the address's own bech32 prefix; null when the prefix is not a known one. */
export function bitcoinNetworkFromAddress(address: string): string | null {
  const a = address.toLowerCase()
  if (a.startsWith('bcrt1')) return 'Bitcoin regtest'
  if (a.startsWith('bc1')) return 'Bitcoin mainnet'
  if (a.startsWith('tb1')) return t('escrow.funding.networkTestnet')
  return null
}

function addressFacts(e: FundingEscrow): FundingFact[] {
  const address = e.multisigAddr
  return [
    address
      ? { label: t('escrow.funding.address'), value: address, mono: true, copy: address }
      : { label: t('escrow.funding.address'), value: t('escrow.funding.notYet') },
    { label: t('escrow.funding.network'), value: (address && bitcoinNetworkFromAddress(address)) ?? t('escrow.funding.unavailable') },
  ]
}

export function deriveFundingInstruction(i: { escrow: FundingEscrow; isBuyer: boolean; isSeller: boolean; assetLabel: string }): FundingInstructionView | null {
  const e = i.escrow
  if (e.type !== 'MULTISIG' || e.status !== 'CREATED' || (!i.isBuyer && !i.isSeller)) return null

  if (!i.isSeller) {
    return {
      viewer: 'buyer',
      title: t('escrow.funding.buyerTitle'),
      facts: addressFacts(e),
      requirements: [],
      note: t(e.multisigAddr ? 'escrow.funding.buyerNoteExplorer' : 'escrow.funding.buyerNoteNoAddress'),
      copyLabel: t('escrow.funding.copyAddress'),
    }
  }

  const rule = amountRule(e)
  const amount = `${e.lockedAmount} ${i.assetLabel}`
  const total = expectedFundingSats(e)
  const exactAmount = total === null ? amount : `${satsToBtcString(total)} ${i.assetLabel}`
  const reserveIncluded = total !== null && total > btcToSats(e.lockedAmount)
  const title = !e.multisigAddr ? t('escrow.funding.titleNoAddress')
    : rule === 'atLeast' ? t('escrow.funding.titleAtLeast', { amount })
    : rule === 'exact' ? t('escrow.funding.titleExact', { amount: exactAmount })
    : t('escrow.funding.titleExactUnavailable')
  const amountFact: FundingFact = rule === 'atLeast' ? { label: t('escrow.funding.minAmount'), value: amount }
    : rule === 'exact' ? { label: t('escrow.funding.exactAmount'), value: exactAmount }
    : { label: t('escrow.funding.exactAmount'), value: t('escrow.funding.unavailableHere') }

  const requirements = [
    t(rule === 'atLeast' ? 'escrow.funding.reqSingle' : 'escrow.funding.reqExact'),
    ...(rule === 'exactUnavailable' ? [t('escrow.funding.reqReserve', { amount })] : []),
    ...(reserveIncluded ? [t('escrow.funding.reqReserveIncluded', { amount })] : []),
    t('escrow.funding.reqConfirmations'),
  ]

  return {
    viewer: 'seller',
    title,
    facts: [amountFact, ...addressFacts(e)],
    requirements: e.multisigAddr ? requirements : [t('escrow.funding.reqNoAddress')],
    note: t('escrow.funding.note'),
    copyLabel: t('escrow.funding.copyAddress'),
  }
}

/** TradeSpecs rows for the funding outpoint the server recorded at lock; only fields that are present. */
export function deriveFundingRecordRows(e: FundingEscrow): FundingFact[] {
  if (e.type !== 'MULTISIG' || !e.txLockId) return []
  return [
    { label: t('escrow.funding.recordDeposit'), value: e.txLockId, mono: true, copy: e.txLockId },
    ...(e.txLockVout !== null && e.txLockVout !== undefined ? [{ label: t('escrow.funding.recordVout'), value: String(e.txLockVout), mono: true }] : []),
    // The provider writes the explorer's sats value here while other readers treat the column as BTC; never guess the unit.
    // fundedAmount is not shown: its unit is inconsistent in the backend (provider writes sats,
    // reconciliation reads BTC), so any rendering could be read as a usable amount. Pending CTO.
  ]
}

/**
 * Plain-language toast for the MULTISIG lock refusals; null for any other error.
 * shortcut: matches the provider's English EscrowError text (no reason code exists); switch to a code when the server sends one.
 */
export function lockRefusalMessage(err: unknown): string | null {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown }
  if (code !== 'ESCROW_ERROR' || typeof message !== 'string') return null
  if (/^No funding UTXO/.test(message)) {
    return t('escrow.funding.refusalNotFound')
  }
  if (/confirmation\(s\)\. Refusing to lock funds/.test(message)) {
    return t('escrow.funding.refusalConfirmations')
  }
  return null
}
