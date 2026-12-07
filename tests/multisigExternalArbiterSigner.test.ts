// MULTISIG with an external arbiter signer (MULTISIG_ARBITER_XPUB + MULTISIG_ARBITER_SIGNER_URL): the node derives the
// committed arbiter key from the xpub alone, holds no arbiter private key, and asks the signer with the recorded
// outpoint, the authority's signed decision, both parties' signed payout destinations and the committed fee terms. Nothing is asked when the
// dispute or the outpoint is missing.
export {}
import * as bitcoin from 'bitcoinjs-lib'
import { recordedAddress } from './helpers/recordedMultisigAddress'
import { arbiterXpub } from '../scripts/arbiter-signer/core'

jest.mock('../src/common/database', () => ({ prisma: {} }))
const mockRequest = jest.fn(async (_req: unknown) => 'signed-psbt')
const mockLoad = jest.fn(async (disputeId: string) => ({ disputeId, escrowId: 'escrow-1', signature: 'sig' }))
const RECORDS = [{ role: 'BUYER' }, { role: 'SELLER' }]
const mockLoadRecords = jest.fn(async (_escrowId: string) => RECORDS)
const TERMS = { commitment: { amount: '0.00100000' }, feePolicy: { protocolFeeRate: '0.01' } }
const mockLoadTerms = jest.fn(async (_escrowId: string) => TERMS)
jest.mock('../src/modules/open-settlement/arbiter-signer-client', () => ({
  requestExternalArbiterSignature: (req: unknown) => mockRequest(req),
  loadSignedRulingDecision: (id: string) => mockLoad(id),
  loadPayoutRecords: (id: string) => mockLoadRecords(id),
  loadCommittedFeeTerms: (id: string) => mockLoadTerms(id),
}))

const ORIGINAL_ENV = process.env
const BUYER_PUBKEY = '021744d7bd3cd8e7f62e7aa8f7db8292680b745d09f8f40377c4bbbc0136d4e299'
const SELLER_PUBKEY = '038e41e2cb09677fd4bde9f232871533925c4b628c25efdb9d572546293850ddd4'
const SIGNER_SEED = 'external-signer-seed'
const XPUB = arbiterXpub({ seed: SIGNER_SEED, network: 'testnet' })
const TXID = 'ab'.repeat(32)

function loadProvider(env: Record<string, string | undefined>) {
  jest.resetModules()
  process.env = { ...ORIGINAL_ENV, MOCK_ESCROW: 'false', MULTISIG_NETWORK: 'testnet', TRUSTED_ARBITRATORS: 'arb-1', MULTISIG_SEED: '', ...env }
  return require('../src/modules/open-settlement/multisig.provider').multisigProvider
}

function disputedEscrow(arbiterPubkey: string, over: Record<string, unknown> = {}) {
  return recordedAddress({
    tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY,
    arbiterPubkey, lockedAmount: '0.001', txLockId: TXID, txLockVout: 0, status: 'DISPUTED', triggeredBy: 'arb-1',
    rulingDisputeId: 'dispute-1', ...over,
  })
}

function unsignedRound(): string {
  const psbt = new bitcoin.Psbt({ network: bitcoin.networks.testnet })
  psbt.addInput({ hash: TXID, index: 0 })
  psbt.addOutput({ address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', value: 99_000n })
  return psbt.toBase64()
}

beforeEach(() => jest.clearAllMocks())
afterAll(() => { process.env = ORIGINAL_ENV })

describe("external arbiter signer: the node holds only the xpub", () => {
  it("the arbiter key derived from the xpub is the key the signer's seed derives", () => {
    const fromXpub = loadProvider({ MULTISIG_ARBITER_XPUB: XPUB, MULTISIG_ARBITER_SIGNER_URL: 'http://127.0.0.1:1' }).getArbiterPubkeyHex('arb-1')
    const fromSeed = loadProvider({ MULTISIG_SEED: SIGNER_SEED }).getArbiterPubkeyHex('arb-1')
    expect(fromXpub).toBe(fromSeed)
  })

  it("a ruling round is sent to the signer with the recorded outpoint, the arbiter, the signed decision, the payout records and the committed fee terms", async () => {
    const provider = loadProvider({ MULTISIG_ARBITER_XPUB: XPUB, MULTISIG_ARBITER_SIGNER_URL: 'http://127.0.0.1:1' })
    const psbtBase64 = unsignedRound()
    await expect(provider.signAsArbiterAtExecution(disputedEscrow(provider.getArbiterPubkeyHex('arb-1')), psbtBase64)).resolves.toBe('signed-psbt')
    expect(mockLoad).toHaveBeenCalledWith('dispute-1')
    expect(mockLoadRecords).toHaveBeenCalledWith('escrow-1')
    expect(mockLoadTerms).toHaveBeenCalledWith('escrow-1')
    expect(mockRequest).toHaveBeenCalledWith({
      psbtBase64, outpoint: { txid: TXID, vout: 0 }, arbiterId: 'arb-1', decision: { disputeId: 'dispute-1', escrowId: 'escrow-1', signature: 'sig' },
      payoutRecords: RECORDS, ...TERMS,
    })
  })

  it.each([
    ["no dispute named", { rulingDisputeId: null }, 'names no dispute'],
    ["no recorded outpoint", { txLockVout: null }, 'no recorded outpoint'],
  ])("%s: the signer is not asked", async (_label, over, message) => {
    const provider = loadProvider({ MULTISIG_ARBITER_XPUB: XPUB, MULTISIG_ARBITER_SIGNER_URL: 'http://127.0.0.1:1' })
    await expect(provider.signAsArbiterAtExecution(disputedEscrow(provider.getArbiterPubkeyHex('arb-1'), over), unsignedRound())).rejects.toThrow(message)
    expect(mockRequest).not.toHaveBeenCalled()
  })

  it("an xpub without a signer URL refuses instead of signing with a seed", async () => {
    const provider = loadProvider({ MULTISIG_ARBITER_XPUB: XPUB, MULTISIG_SEED: SIGNER_SEED })
    await expect(provider.signAsArbiterAtExecution(disputedEscrow(provider.getArbiterPubkeyHex('arb-1')), unsignedRound())).rejects.toThrow('MULTISIG_ARBITER_XPUB is set without MULTISIG_ARBITER_SIGNER_URL')
    expect(mockRequest).not.toHaveBeenCalled()
  })
})
