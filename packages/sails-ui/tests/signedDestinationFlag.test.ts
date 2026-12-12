import { signingViewer } from '../src/lib/payoutRecord'

const MINE = 'bcrt1qyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zs4w3j0'
const OTHER = 'bcrt1qzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3lgth6c'
const escrow = { id: 'escrow-1', type: 'MULTISIG', payoutRecordsRequired: false, participantKeys: [], payoutDestinations: [] } as Parameters<typeof signingViewer>[0]
const memory = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
}

describe("a destination signed on this device", () => {
  it("is the one compared, whatever the records flag says", () => {
    const storage = memory()
    storage.setItem(`sails-signed-payout:${escrow.id}:buyer`, MINE)
    expect(signingViewer(escrow, 'buyer', OTHER, storage)).toMatchObject({ ownPayoutAddress: MINE, signedOnDevice: true })
  })
})
