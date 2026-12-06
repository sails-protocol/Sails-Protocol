/**
 * External arbiter signer: the checks it runs before co-signing a MULTISIG ruling round. It runs in its own process,
 * with its own seed, its own list of trusted authority keys and its own explorer; nothing the node says is taken on
 * trust except the round to check.
 *
 * What authorizes a signature: the authority's decision v2 (it names the funding outpoint) and both parties' signed
 * payout destination records. Refused (SignerRefusal.code) when:
 *   - the decision is not v2 or does not verify against this signer's own key for that authority, or was not issued
 *     by the arbiter asked to sign;
 *   - the round does not spend exactly one input, the outpoint the decision names;
 *   - the input's script is not a 2-of-3 that includes this signer's key for that arbiter;
 *   - the chain (this signer's explorer) does not show that outpoint paying that script and that amount, or shows it
 *     already spent by another transaction;
 *   - the two records are not one BUYER and one SELLER of this escrow and network, signed by the two other keys of the
 *     script (distinct, neither the arbiter's), each verifying; or a destination is the escrow's own script;
 *   - the outputs are not exactly the beneficiary's destination (RELEASE: buyer, REFUND: seller) or, for SPLIT, the
 *     buyer's and the seller's destinations with the shared split of the pool; any other output is refused, so rounds
 *     that collect a protocol fee are not signed here;
 *   - the miner fee is not positive or is above the cap;
 *   - this outpoint was already signed for another transaction, or this decision for another outpoint (ledger).
 * The ledger only prevents a second execution; it never authorizes one. The same round is signed again on request.
 */
import * as ecc from 'tiny-secp256k1'
import { BIP32Factory } from 'bip32'
import * as bitcoin from 'bitcoinjs-lib'
import { createHash } from 'crypto'
import { verifyAuthorityDecisionSignature, type AuthorityDecisionPayload } from '../../src/modules/open-settlement/arbitration-authority'
import {
  destinationFitsNetwork, destinationScript, verifyPayoutDestinationSignature, type SignedPayoutDestination,
} from '../../src/modules/open-settlement/payout-destination'
import { splitPool } from '../../src/modules/open-settlement/split-allocation'

bitcoin.initEccLib(ecc)
const bip32 = BIP32Factory(ecc)

export interface SignRequest {
  psbtBase64: string
  outpoint: { txid: string; vout: number }
  arbiterId: string
  decision: AuthorityDecisionPayload & { signature: string }
  payoutRecords: SignedPayoutDestination[]
}

export interface Ledger {
  /** txid already signed for this outpoint ("txid:vout"), if any. */
  spendFor(outpoint: string): string | undefined
  /** outpoint this decision (disputeId) was already used for, if any. */
  outpointFor(disputeId: string): string | undefined
  /** Durable before it returns. */
  record(outpoint: string, txid: string, disputeId: string): void
}

export interface SignerDeps {
  seed: string
  network: 'mainnet' | 'testnet' | 'regtest'
  authorities: Record<string, string>
  maxFeeSats: number
  ledger: Ledger
  /** GET against this signer's own explorer (Esplora API); returns parsed JSON. */
  explorer(path: string): Promise<unknown>
}

export class SignerRefusal extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

const refuse = (code: string, message: string): never => { throw new SignerRefusal(code, message) }

export function networkOf(name: SignerDeps['network']): bitcoin.Network {
  if (name === 'mainnet') return bitcoin.networks.bitcoin
  if (name === 'regtest') return bitcoin.networks.regtest
  return bitcoin.networks.testnet
}

// Same derivation as the node's multisig provider: master = sha256(seed); arbiter key = m/0'/0/index.
const keyIndexFor = (id: string): number => createHash('sha256').update(`arbiter:${id}`).digest().readUInt32BE(0) % 0x7fffffff
const master = (deps: Pick<SignerDeps, 'seed' | 'network'>) => bip32.fromSeed(createHash('sha256').update(deps.seed).digest(), networkOf(deps.network))
export const arbiterKey = (deps: Pick<SignerDeps, 'seed' | 'network'>, arbiterId: string) => master(deps).derivePath(`m/0'/0/${keyIndexFor(arbiterId)}`)
/** The xpub the node is configured with (MULTISIG_ARBITER_XPUB): the m/0' node, public only. */
export const arbiterXpub = (deps: Pick<SignerDeps, 'seed' | 'network'>): string => master(deps).derivePath("m/0'").neutered().toBase58()

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** Both records: one BUYER, one SELLER, of this escrow and network, by the two non-arbiter keys of the script. */
function checkRecords(records: SignedPayoutDestination[], escrowId: string, deps: SignerDeps, scriptKeys: string[], arbiterHex: string, escrowScript: Buffer) {
  if (!Array.isArray(records) || records.length !== 2) refuse('RECORD_INVALID', 'exactly two payout destination records are required')
  const buyer = records.find((r) => r.role === 'BUYER')
  const seller = records.find((r) => r.role === 'SELLER')
  if (!buyer || !seller) return refuse('RECORD_INVALID', 'the records must be one BUYER and one SELLER')
  if (buyer.signerPubkey === seller.signerPubkey) refuse('RECORD_INVALID', 'the two records are signed by the same key')
  if (buyer.commitmentDigest !== seller.commitmentDigest) refuse('RECORD_INVALID', 'the two records bind different commitments')
  for (const r of [buyer, seller]) {
    if (r.escrowId !== escrowId) refuse('RECORD_INVALID', `the ${r.role} record is for another escrow`)
    if (r.network !== deps.network) refuse('RECORD_INVALID', `the ${r.role} record is for network ${r.network}`)
    if (r.signerPubkey === arbiterHex || !scriptKeys.includes(r.signerPubkey)) refuse('RECORD_INVALID', `the ${r.role} record is not signed by a party key of the script`)
    if (!verifyPayoutDestinationSignature(r, r.signature, r.signerPubkey)) refuse('RECORD_INVALID', `the ${r.role} record signature does not verify`)
    if (!destinationFitsNetwork(r.destination, deps.network)) refuse('RECORD_INVALID', `the ${r.role} destination is not a ${deps.network} address`)
    if (destinationScript(r.destination, deps.network).equals(escrowScript)) refuse('RECORD_INVALID', `the ${r.role} destination is the escrow itself`)
  }
  return { buyer, seller }
}

export async function checkAndSign(req: SignRequest, deps: SignerDeps): Promise<{ signedPsbtBase64: string; txid: string }> {
  const { signature, ...decision } = req.decision
  if (decision.version !== 2 || typeof decision.outpoint !== 'string') refuse('DECISION_VERSION', 'only an authority decision v2 bound to an outpoint is accepted')
  const authorityKey = deps.authorities[decision.authorityId]
  if (!authorityKey) refuse('AUTHORITY_UNKNOWN', `authority ${decision.authorityId} is not trusted by this signer`)
  let verified = false
  try { verified = verifyAuthorityDecisionSignature(decision, signature, authorityKey) } catch { verified = false }
  if (!verified) refuse('DECISION_SIGNATURE_INVALID', 'the decision does not verify against the trusted authority key')
  if (decision.authorityId !== req.arbiterId) refuse('ARBITER_MISMATCH', 'the decision was not issued by the arbiter asked to sign')

  const network = networkOf(deps.network)
  const psbt = bitcoin.Psbt.fromBase64(req.psbtBase64, { network })
  const tx = psbt.data.globalMap.unsignedTx as unknown as { toBuffer(): Buffer }
  const unsigned = bitcoin.Transaction.fromBuffer(tx.toBuffer())
  if (unsigned.ins.length !== 1) refuse('INPUT_COUNT', `the round spends ${unsigned.ins.length} inputs, not exactly one`)
  const inputTxid = Buffer.from(unsigned.ins[0].hash).reverse().toString('hex')
  if (inputTxid !== req.outpoint.txid || unsigned.ins[0].index !== req.outpoint.vout) refuse('OUTPOINT_MISMATCH', 'the round does not spend the named outpoint')
  const outpoint = `${req.outpoint.txid}:${req.outpoint.vout}`
  if (decision.outpoint !== outpoint) refuse('OUTPOINT_NOT_DECIDED', 'the decision was signed for another outpoint')

  const input = psbt.data.inputs[0]
  if (!input.witnessScript || !input.witnessUtxo) refuse('SCRIPT_MISSING', 'the round carries no witness script or witness UTXO')
  const p2ms = bitcoin.payments.p2ms({ output: input.witnessScript!, network })
  if (p2ms.m !== 2 || p2ms.n !== 3) refuse('SCRIPT_NOT_2_OF_3', 'the input script is not a 2-of-3 multisig')
  const scriptKeys = p2ms.pubkeys!.map(hex)
  const arbiterHex = hex(arbiterKey(deps, req.arbiterId).publicKey)
  if (!scriptKeys.includes(arbiterHex)) refuse('ARBITER_KEY_NOT_IN_SCRIPT', "this signer's key for that arbiter is not in the script")
  const p2wsh = bitcoin.payments.p2wsh({ redeem: p2ms, network })
  const escrowScript = Buffer.from(p2wsh.output!)
  if (!escrowScript.equals(Buffer.from(input.witnessUtxo!.script))) refuse('SCRIPT_MISMATCH', 'the witness UTXO does not pay the witness script')
  const value = Number(input.witnessUtxo!.value)

  const chainTx = await deps.explorer(`/tx/${req.outpoint.txid}`) as { vout?: { scriptpubkey: string; value: number }[] }
  const out = chainTx.vout?.[req.outpoint.vout]
  if (!out || out.value !== value || out.scriptpubkey !== escrowScript.toString('hex')) refuse('CHAIN_MISMATCH', 'the chain does not show this outpoint paying this script and amount')
  const txid = unsigned.getId()
  const spend = await deps.explorer(`/tx/${req.outpoint.txid}/outspend/${req.outpoint.vout}`) as { spent?: boolean; txid?: string }
  if (spend.spent && spend.txid !== txid) refuse('OUTPOINT_ALREADY_SPENT', 'the outpoint is already spent by another transaction')

  const { buyer, seller } = checkRecords(req.payoutRecords, decision.escrowId, deps, scriptKeys, arbiterHex, escrowScript)
  const outs = unsigned.outs.map((o) => ({ script: Buffer.from(o.script), value: BigInt(o.value) }))
  const pays = (i: number, destination: string) => outs[i].script.equals(destinationScript(destination, deps.network))
  if (decision.outcome === 'RELEASE' || decision.outcome === 'REFUND') {
    const to = decision.outcome === 'RELEASE' ? buyer : seller
    if (outs.length !== 1 || !pays(0, to.destination)) refuse('DESTINATION_MISMATCH', `a ${decision.outcome} round must pay exactly the ${to.role} destination`)
  } else {
    const split = splitPool(outs.reduce((s, o) => s + o.value, 0n), decision.buyerBps!)
    if (outs.length !== 2 || !pays(0, buyer.destination) || !pays(1, seller.destination) || outs[0].value !== split.buyer || outs[1].value !== split.seller) {
      refuse('DESTINATION_MISMATCH', 'a SPLIT round must pay exactly the buyer and the seller destinations with the decided split')
    }
  }

  const fee = value - unsigned.outs.reduce((s, o) => s + Number(o.value), 0)
  if (!(fee > 0) || fee > deps.maxFeeSats) refuse('FEE_ABOVE_CAP', `miner fee ${fee} sats is outside (0, ${deps.maxFeeSats}]`)

  const signedFor = deps.ledger.spendFor(outpoint)
  if (signedFor !== undefined && signedFor !== txid) refuse('ALREADY_SIGNED_OTHER_SPEND', `outpoint already signed for transaction ${signedFor}`)
  const usedOn = deps.ledger.outpointFor(decision.disputeId)
  if (usedOn !== undefined && usedOn !== outpoint) refuse('DECISION_ALREADY_USED', `decision already used for outpoint ${usedOn}`)
  if (signedFor === undefined) deps.ledger.record(outpoint, txid, decision.disputeId)

  psbt.signInput(0, arbiterKey(deps, req.arbiterId) as unknown as bitcoin.Signer, [bitcoin.Transaction.SIGHASH_ALL])
  return { signedPsbtBase64: psbt.toBase64(), txid }
}
