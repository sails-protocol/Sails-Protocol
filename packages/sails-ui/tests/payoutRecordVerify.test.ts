// Item C: on an escrow with signed payout records, a round is refused unless it pays what the person signed on this device.
jest.mock('../src/lib/releaseProfile', () => jest.requireActual('../rehearsal/releaseProfile'))

import { generateEscrowKeypair, signPayoutDestination } from '@satsails/p2p-trading-sdk'
import { ESCROW_KEY_STORAGE_KEY, signingViewer, submitPayoutRecord } from '../src/lib/payoutRecord'
import { assertOwnDestination } from '../src/lib/signingDestination'
import { checkMultisigPending } from '../src/lib/multisigSigningIntent'
import { t } from '../src/i18n'

const MINE = 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85'
const OTHER = 'bcrt1qsomeoneelse'
const escrow = { id: 'e1', type: 'MULTISIG', payoutRecordsRequired: true, commitmentPair: { commitmentDigest: 'c'.repeat(64) } } as any

const memory = () => {
  const values = new Map<string, string>()
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) }
}
const record = (storage: ReturnType<typeof memory>, submitKey: jest.Mock, destination = MINE) =>
  submitPayoutRecord({ escrow, role: 'buyer', destination, loadKey: async () => generateEscrowKeypair(), submitKey, storage })
const refusal = (toAddress: string, storage: ReturnType<typeof memory>) => {
  try {
    // The node's registration says whatever pays `toAddress`: it must not matter on these escrows.
    assertOwnDestination({ kind: 'release', toAddress }, signingViewer(escrow, 'buyer', toAddress, storage))
    return ''
  } catch (e: any) {
    return e.userMessage as string
  }
}

describe('own destination on an escrow with signed payout records', () => {
  it("passes a round that pays what was signed on this device", async () => {
    const storage = memory()
    await record(storage, jest.fn().mockResolvedValue({}))
    expect(refusal(MINE, storage)).toBe('')
  })

  it("refuses a divergent destination, whatever the node registration says", async () => {
    const storage = memory()
    await record(storage, jest.fn().mockResolvedValue({}))
    expect(refusal(OTHER, storage)).toBe(t('escrow.multisig.signedPayoutMismatch'))
  })

  it("refuses when this device has no signed destination", () => {
    expect(refusal(MINE, memory())).toBe(t('escrow.multisig.noSignedPayout'))
  })

  it("forgets a record the node definitely refused, and keeps one whose answer was lost", async () => {
    const refused = memory()
    await expect(record(refused, jest.fn().mockRejectedValue({ statusCode: 409 }))).rejects.toBeDefined()
    expect(refusal(MINE, refused)).toBe(t('escrow.multisig.noSignedPayout'))

    const lost = memory()
    await expect(record(lost, jest.fn().mockRejectedValue(new Error('network')))).rejects.toThrow('network')
    expect(refusal(MINE, lost)).toBe('')
    // A later, different address that the node refuses does not replace the one that may be recorded.
    await expect(record(lost, jest.fn().mockRejectedValue({ statusCode: 409 }), 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080')).rejects.toBeDefined()
    expect(refusal(MINE, lost)).toBe('')
  })

  const counterparty = generateEscrowKeypair()
  const buyerRecord = {
    role: 'BUYER', destination: MINE, network: 'regtest', signerPubkey: counterparty.publicKeyHex.toLowerCase(),
    signature: signPayoutDestination({ commitmentDigest: 'c'.repeat(64), escrowId: 'e1', role: 'BUYER', destination: MINE, network: 'regtest' }, counterparty.privateKey),
  }
  const recorded = {
    ...escrow,
    participantKeys: [{ role: 'buyer', publicKeyHex: counterparty.publicKeyHex }, { role: 'seller', publicKeyHex: '03bb' }],
    payoutDestinations: [buyerRecord],
  }
  const asSeller = (toAddress: string, from = recorded) => () =>
    assertOwnDestination({ kind: 'release', toAddress }, signingViewer(from, 'seller', null, memory()))

  it("refuses the co-signer a release that does not pay the buyer's record, or when there is none", () => {
    expect(asSeller(MINE)).not.toThrow()
    expect(asSeller(OTHER)).toThrow('recorded for the other party')
    expect(asSeller(MINE, { ...recorded, payoutDestinations: [] })).toThrow('recorded for the other party')
  })

  it("refuses the co-signer a record whose signature does not verify, and accepts one that does", () => {
    const buyer = generateEscrowKeypair()
    const signed = signPayoutDestination({ commitmentDigest: 'c'.repeat(64), escrowId: 'e1', role: 'BUYER', destination: MINE, network: 'regtest' }, buyer.privateKey)
    const from = (signature: string, destination = MINE) => ({
      ...escrow,
      participantKeys: [{ role: 'buyer', publicKeyHex: buyer.publicKeyHex }, { role: 'seller', publicKeyHex: '03bb' }],
      payoutDestinations: [{ role: 'BUYER', destination, network: 'regtest', signerPubkey: buyer.publicKeyHex.toLowerCase(), signature }],
    })
    expect(asSeller(MINE, from(signed))).not.toThrow()
    // The node swapped the address and kept the signature: the swapped one is not signed for.
    expect(asSeller(OTHER, from(signed, OTHER))).toThrow('recorded for the other party')
    expect(asSeller(MINE, from(''))).toThrow('recorded for the other party')
  })

  it("refuses the co-signer a record that arrives without a signature", () => {
    const { signature: _signature, ...unsigned } = buyerRecord
    expect(asSeller(MINE, { ...recorded, payoutDestinations: [unsigned as typeof buyerRecord] })).toThrow('recorded for the other party')
  })

  it("never signs a split: its outputs cannot be verified on the device", () => {
    expect(checkMultisigPending({ ...recorded, multisigAddr: MINE }, { kind: 'split' } as any).status).toBe('cannotVerify')
  })

  describe('on a device that does not remember what was signed', () => {
    const key = generateEscrowKeypair()
    const fields = { commitmentDigest: 'c'.repeat(64), escrowId: 'e1', role: 'BUYER' as const, destination: MINE, network: 'regtest' as const }
    const node = (over: object = {}) => ({
      ...escrow,
      participantKeys: [{ role: 'buyer', publicKeyHex: key.publicKeyHex }],
      payoutDestinations: [{ role: 'BUYER', destination: MINE, network: 'regtest', signerPubkey: key.publicKeyHex, signature: signPayoutDestination(fields, key.privateKey), ...over }],
    })
    const device = (publicKeyHex = key.publicKeyHex) => {
      const storage = memory()
      storage.setItem(ESCROW_KEY_STORAGE_KEY, JSON.stringify({ publicKeyHex }))
      return storage
    }
    const own = (from: any, storage = device()) => signingViewer(from, 'buyer', null, storage).ownPayoutAddress

    it("takes the node copy once its signature verifies under this device's own escrow key", () => {
      expect(own(node())).toBe(MINE)
    })

    it.each([
      ["no signature", { signature: undefined }],
      ["a destination the signature does not cover", { destination: OTHER }],
      ["another network", { network: 'testnet' }],
      ["a signature by another key", { signature: signPayoutDestination(fields, generateEscrowKeypair().privateKey) }],
    ])("refuses %s", (_name, over) => {
      expect(own(node(over))).toBeNull()
    })

    it("refuses a record signed for another escrow, and a device without this key", () => {
      expect(own({ ...node(), id: 'e2' })).toBeNull()
      expect(own(node(), memory())).toBeNull()
      expect(own(node(), device(generateEscrowKeypair().publicKeyHex))).toBeNull()
    })
  })

  it("keeps the node registration for escrows without signed records", () => {
    expect(signingViewer({ ...escrow, payoutRecordsRequired: false }, 'buyer', MINE, memory())).toEqual({ role: 'buyer', ownPayoutAddress: MINE })
  })
})
