// Party-signed payout destination record: the server (src/modules/open-settlement/payout-destination.ts) and the SDK
// (packages/sails-sdk/src/modules/payout-destination.ts) sign and verify the same bytes. A fixed vector, computed
// independently (RFC 6979 ECDSA over the BIP-340-style tagged hash), holds both to it.
import { createHash } from 'crypto'
import * as ecc from 'tiny-secp256k1'
import {
  canonicalizePayoutDestination, decodeAddressNetwork, destinationFitsNetwork, payoutDestinationDigest,
  verifyPayoutDestinationSignature, type PayoutDestinationFields,
} from '../src/modules/open-settlement/payout-destination'
import {
  canonicalizePayoutDestination as sdkCanonicalize, payoutDestinationDigest as sdkDigest,
  signPayoutDestination, verifyPayoutDestination,
} from '../packages/sails-sdk/src/modules/payout-destination'

const PRIV = '0db0e2ae87fc987beac507dbe7481de1baef89bc08293cb448eabcc8ef0a8865' // sha256('payout-destination-vector')
const PUB = '0336b2ab4181a4fc9b9b1ae5abb63b4781dc40f80bf3de86993722258f608aaedf'
const FIELDS: PayoutDestinationFields = {
  commitmentDigest: 'ab'.repeat(32), escrowId: 'escrow-vector-1', role: 'BUYER',
  destination: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', network: 'testnet',
}
const DIGEST = 'bd89548f984d091be64b07836f4fa2051a1d570420f1ff160e79e270e169cd2d'
const SIG = '92c7c256c6522f71251433eb28fde1c0b1f7fc6e0b1ab2396ea9c177aece7a7152149f497e61028ea1df08d70cf2d2229c6aec2d54cc60deb0ea4bd6569f2322'
const N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')

describe("payout destination record: fixed vector, server and SDK (D1)", () => {
  it("both sides canonicalize and hash to the vector digest", () => {
    expect(canonicalizePayoutDestination(FIELDS)).toBe(sdkCanonicalize(FIELDS))
    expect(payoutDestinationDigest(FIELDS).toString('hex')).toBe(DIGEST)
    expect(Buffer.from(sdkDigest(FIELDS)).toString('hex')).toBe(DIGEST)
  })

  it("the SDK signs the vector signature and both sides verify it", () => {
    expect(signPayoutDestination(FIELDS, Buffer.from(PRIV, 'hex'))).toBe(SIG)
    expect(verifyPayoutDestinationSignature(FIELDS, SIG, PUB)).toBe(true)
    expect(verifyPayoutDestination(FIELDS, SIG, PUB)).toBe(true)
  })

  it("the digest is the tagged hash, not a plain sha256 of the fields", () => {
    const plain = createHash('sha256').update(canonicalizePayoutDestination(FIELDS)).digest()
    expect(plain.toString('hex')).not.toBe(DIGEST)
    const sigOverPlain = Buffer.from(ecc.sign(plain, Buffer.from(PRIV, 'hex'))).toString('hex')
    expect(verifyPayoutDestinationSignature(FIELDS, sigOverPlain, PUB)).toBe(false)
    expect(verifyPayoutDestination(FIELDS, sigOverPlain, PUB)).toBe(false)
  })

  it("the high-S form of a valid signature is refused on both sides", () => {
    const s = BigInt('0x' + SIG.slice(64))
    const highS = SIG.slice(0, 64) + (N - s).toString(16).padStart(64, '0')
    expect(verifyPayoutDestinationSignature(FIELDS, highS, PUB)).toBe(false)
    expect(verifyPayoutDestination(FIELDS, highS, PUB)).toBe(false)
  })

  it.each([
    ['role', { role: 'SELLER' as const }],
    ['escrow', { escrowId: 'escrow-vector-2' }],
    ['destination', { destination: 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7' }],
    ['commitment', { commitmentDigest: 'cd'.repeat(32) }],
    ['network', { network: 'regtest' as const }],
  ])("the vector signature does not verify with another %s", (_name, over) => {
    expect(verifyPayoutDestinationSignature({ ...FIELDS, ...over }, SIG, PUB)).toBe(false)
    expect(verifyPayoutDestination({ ...FIELDS, ...over }, SIG, PUB)).toBe(false)
  })

  it("malformed fields are refused before hashing (separator injection, unknown role or network)", () => {
    for (const bad of [{ escrowId: 'a\x1fb' }, { role: 'ARBITER' }, { network: 'signet' }, { destination: '' }]) {
      expect(() => canonicalizePayoutDestination({ ...FIELDS, ...bad } as PayoutDestinationFields)).toThrow()
      expect(() => sdkCanonicalize({ ...FIELDS, ...bad } as PayoutDestinationFields)).toThrow()
      expect(verifyPayoutDestinationSignature({ ...FIELDS, ...bad } as PayoutDestinationFields, SIG, PUB)).toBe(false)
    }
  })
})

describe("payout destination network: full decode, never a prefix (D4)", () => {
  it.each([
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'mainnet'],
    ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', 'mainnet'],
    ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'testnet'],
    ['mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', 'testnet'],
    ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'regtest'],
  ])("%s decodes as %s", (address, network) => {
    expect(decodeAddressNetwork(address)).toBe(network)
  })

  it.each([
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', // bad checksum, right prefix
    'tb1qnotanaddress',
    '',
  ])("%j does not decode", (address) => {
    expect(decodeAddressNetwork(address)).toBeNull()
    expect(destinationFitsNetwork(address, 'mainnet')).toBe(false)
  })

  it("a destination fits only its own network; regtest also takes base58 test addresses", () => {
    expect(destinationFitsNetwork('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'testnet')).toBe(false)
    expect(destinationFitsNetwork('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'mainnet')).toBe(false)
    expect(destinationFitsNetwork('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'regtest')).toBe(false)
    expect(destinationFitsNetwork('mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', 'regtest')).toBe(true)
    expect(destinationFitsNetwork('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'regtest')).toBe(true)
  })
})
