import { buildGen2Escrow, descriptorChecksum, verifyGen2EscrowAddress } from '../src/modules/gen2-escrow'

// Reference vector produced by an unmodified Bitcoin Core 32.1 (getdescriptorinfo + deriveaddresses, regtest)
// for x-only keys of the scalars 0x01..01 (buyer), 0x02..02 (seller), 0x03..03, 0x05..05, 0x06..06 (arbiters) and
// r = 0x04..04.
const KEYS = {
  buyer: '1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
  seller: '4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766',
  arbiters: [
    '531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337',
    '62c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7',
    'f006a18d5653c4edf5391ff23a61f03ff83d237e880ee61187fa9f379a028e0a',
  ] as [string, string, string],
}
const R = '04'.repeat(32)
const CORE = {
  internal: 'be33307125a73181bbf82c33ef413a0b4bc459a19536675cd3064e1a059243ab',
  descriptor: 'tr(be33307125a73181bbf82c33ef413a0b4bc459a19536675cd3064e1a059243ab,{multi_a(2,1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f,4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766),{and_v(v:pk(1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f),multi_a(2,531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337,62c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7,f006a18d5653c4edf5391ff23a61f03ff83d237e880ee61187fa9f379a028e0a)),and_v(v:pk(4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766),multi_a(2,531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337,62c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7,f006a18d5653c4edf5391ff23a61f03ff83d237e880ee61187fa9f379a028e0a))}})#aew88vgz',
  address: 'bcrt1pr99dty5lknm0eqsk5dkk3zk0ynn9k83hhww47un3m9ckdfm423tqktqc6g',
}

describe("Generation-2 escrow output", () => {
  test("rebuilds the internal key, descriptor and address a real wallet derives", () => {
    const escrow = buildGen2Escrow(KEYS, R, 'regtest')
    expect(escrow.internalKey).toBe(CORE.internal)
    expect(escrow.descriptor).toBe(CORE.descriptor)
    expect(escrow.address).toBe(CORE.address)
  })

  test("every leaf needs the buyer or the seller; arbitral leaves need 2 of the 3 arbiters", () => {
    const { leaves } = buildGen2Escrow(KEYS, R, 'regtest')
    const [a1, a2, a3] = KEYS.arbiters
    expect(leaves.buyerSeller).toBe(`20${KEYS.buyer}ac20${KEYS.seller}ba529c`)
    expect(leaves.buyerQuorum).toBe(`20${KEYS.buyer}ad20${a1}ac20${a2}ba20${a3}ba529c`)
    expect(leaves.sellerQuorum).toBe(`20${KEYS.seller}ad20${a1}ac20${a2}ba20${a3}ba529c`)
  })

  test("descriptor checksum matches BIP-380", () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm')
  })

  test("a different per-escrow value gives a different internal key and address", () => {
    const other = buildGen2Escrow(KEYS, '05'.repeat(32), 'regtest')
    expect(other.internalKey).not.toBe(CORE.internal)
    expect(other.address).not.toBe(CORE.address)
  })

  test("verifies only the exact address", () => {
    expect(verifyGen2EscrowAddress(KEYS, R, 'regtest', CORE.address)).toBe(true)
    expect(verifyGen2EscrowAddress({ ...KEYS, buyer: KEYS.seller, seller: KEYS.buyer }, R, 'regtest', CORE.address)).toBe(false)
    expect(verifyGen2EscrowAddress(KEYS, R, 'mainnet', CORE.address)).toBe(false)
  })

  test.each([
    ['a key that is not a point', { ...KEYS, buyer: 'ff'.repeat(32) }, R],
    ['repeated keys', { ...KEYS, seller: KEYS.buyer }, R],
    ['a party key reused as an arbiter key', { ...KEYS, arbiters: [KEYS.buyer, KEYS.arbiters[1], KEYS.arbiters[2]] as [string, string, string] }, R],
    ['two arbiters with the same key', { ...KEYS, arbiters: [KEYS.arbiters[0], KEYS.arbiters[0], KEYS.arbiters[2]] as [string, string, string] }, R],
    ['two arbiters instead of three', { ...KEYS, arbiters: KEYS.arbiters.slice(0, 2) as unknown as [string, string, string] }, R],
    ['a zero r', KEYS, '00'.repeat(32)],
    ['a short r', KEYS, '04'],
  ])("refuses %s", (_label, keys, r) => {
    expect(() => buildGen2Escrow(keys, r, 'regtest')).toThrow('gen2 escrow')
  })
})
