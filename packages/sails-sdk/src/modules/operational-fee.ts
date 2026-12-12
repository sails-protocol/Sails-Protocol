/**
 * The operational miner-fee ceiling, below the extreme one that verifySigningIntent() always applies. The wallet judges
 * the fee in the PSBT against a market rate it read from its OWN chain source, never from the Sails node. It holds no
 * state: a confirmation is bound to the exact PSBT bytes.
 */
import * as bitcoin from 'bitcoinjs-lib'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  SigningIntentVerificationError, verifyAndSignEscrowPsbt, verifySigningIntent, type ExpectedSigningIntent,
} from './wallet-verification'

export interface MinerFeeConditions {
  /** sat/vB, read now from a chain source independent of the Sails node. No reading, no signature. */
  referenceFeeRate: number
  /** sat/vB cap of the signed fee policy. Applies to RELEASE and SPLIT only: it never limits a REFUND. */
  committedMaxFeeRate?: number
  /** The `digest` of a `confirmationRequired` result, passed back only after the person confirmed those figures. */
  confirmedDigest?: string
}

export type OperationalSigningResult =
  | { status: 'signed'; signedPsbtBase64: string }
  /** Nothing was signed or sent. No time frame is implied. */
  | { status: 'waitingForNetworkConditions'; message: string; feeSats: bigint; maxFeeSats: bigint; referenceFeeRate: number }
  /** Nothing was signed. The fee takes more than 10% of the funding input: show these figures and ask. */
  | {
    status: 'confirmationRequired'; digest: string; feeSats: bigint; inputSats: bigint; referenceFeeRate: number
    outputs: Array<{ address: string; value: bigint }>
  }

const positive = (n: number) => Number.isFinite(n) && n > 0

/**
 * verifyAndSignEscrowPsbt() under current network conditions. Throws SigningIntentVerificationError for anything wrong
 * with the transaction itself; a fee that is only too high for now is `waitingForNetworkConditions`.
 */
export function verifyAndSignWithinNetworkConditions(
  psbtBase64: string, expected: ExpectedSigningIntent, requiredSignersActual: string[], privateKey: Uint8Array,
  conditions: MinerFeeConditions,
): OperationalSigningResult {
  const { referenceFeeRate, committedMaxFeeRate, confirmedDigest } = conditions
  if (!positive(referenceFeeRate)) throw new Error('a positive independent reference fee rate is required')
  if (committedMaxFeeRate !== undefined && !positive(committedMaxFeeRate)) throw new Error('invalid committed fee rate cap')

  const { mismatches } = verifySigningIntent(psbtBase64, expected, requiredSignersActual)
  const others = mismatches.filter((m) => m.field !== 'minerFeeCeiling')
  if (others.length > 0) throw new SigningIntentVerificationError(others)

  // The intent matched, so the PSBT parses and has its one input with a witnessUtxo. Every figure below is from it.
  const psbt = bitcoin.Psbt.fromBase64(psbtBase64)
  const inputSats = BigInt(psbt.data.inputs[0].witnessUtxo!.value)
  const scripts = psbt.txOutputs
  const feeSats = inputSats - scripts.reduce((sum, o) => sum + BigInt(o.value), 0n)
  // Outputs above the input are an invalid transaction, not a fee to wait out.
  if (feeSats < 0n) throw new SigningIntentVerificationError(mismatches)

  let rate = Math.max(2 * referenceFeeRate, 5)
  if (expected.operation !== 'REFUND' && committedMaxFeeRate !== undefined) rate = Math.min(rate, committedMaxFeeRate)
  const maxFeeSats = BigInt(Math.ceil(rate * (11 + 110 + 43 * scripts.length)))
  if (feeSats > maxFeeSats || mismatches.length > 0) {
    return { status: 'waitingForNetworkConditions', message: 'Waiting for network conditions.', feeSats, maxFeeSats, referenceFeeRate }
  }

  const digest = bytesToHex(sha256(utf8ToBytes(psbtBase64)))
  if (feeSats * 10n > inputSats && confirmedDigest !== digest) {
    return { status: 'confirmationRequired', digest, feeSats, inputSats, referenceFeeRate, outputs: expected.outputs.map((o) => ({ ...o })) }
  }
  return { status: 'signed', signedPsbtBase64: verifyAndSignEscrowPsbt(psbtBase64, expected, requiredSignersActual, privateKey) }
}
