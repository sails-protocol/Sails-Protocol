// BIP-137 P2WPKH verification (#885, wallet link). The two vectors are REAL signatures produced by
// @tetherto/wdk-wallet-btc 1.0.0-beta.19 `account.sign()` (BIP-84 account 0 of the public "test ... junk" mnemonic;
// no secret). Generated once with a script that lives with the evidence, not with the code.
import { verifyBitcoinMessage } from '../src/common/bitcoin-message'

const MESSAGE = 'sails-console-wallet-binding-v1\nvector'
const REGTEST = {
  address: 'bcrt1qquv9lg5g2r4jkr0ahun0ddfg5xntxjelwjpnuw',
  signature: 'J8DHl+v1dAsc7k8SwTFezVcHgeciecjf20EcHblfk4yMSfDF32aSMjRYwzH88GGfGTPoSLp6BZQ9qO9+stsMKv4=',
}
const MAINNET = {
  address: 'bc1q4qw42stdzjqs59xvlrlxr8526e3nunw7mp73te',
  signature: 'J2GhUXNnq4VaTcdQ/kMXS6fg7xRl0/b6CjjKMA6XMzG9Sy8VKj55JHos6qtp0osSZEp9ELDxvITus0Se9Ok+RSw=',
}

// A 341-byte message, longer than one CompactSize byte, signed by the real WDK (regtest, same key as REGTEST).
const LONG = {
  message: Array.from({ length: 9 }, (_, i) => `line-${i}:` + 'x'.repeat(30)).join('\n'),
  signature: 'J0TyAD7NtgF5J4VobHtS5GsixuXSVx1x8OSGnY0pyrGLWFt1D6+dBFv/9wz1PPT2RTVZKjLPkziBCEO4JZFqT0E=',
}

describe("verifyBitcoinMessage", () => {
  it("accepts a real WDK signature over a message longer than 252 bytes", () => {
    expect(Buffer.byteLength(LONG.message)).toBe(341)
    expect(verifyBitcoinMessage(LONG.message, REGTEST.address, LONG.signature, 'regtest')).toBe(true)
    expect(verifyBitcoinMessage(LONG.message + 'x', REGTEST.address, LONG.signature, 'regtest')).toBe(false)
  })

  it("accepts the real WDK signatures on regtest and mainnet", () => {
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, REGTEST.signature, 'regtest')).toBe(true)
    expect(verifyBitcoinMessage(MESSAGE, MAINNET.address, MAINNET.signature, 'mainnet')).toBe(true)
  })

  it("refuses a changed message", () => {
    expect(verifyBitcoinMessage(MESSAGE + ' ', REGTEST.address, REGTEST.signature, 'regtest')).toBe(false)
  })

  it("refuses the signature of another key's address", () => {
    expect(verifyBitcoinMessage(MESSAGE, MAINNET.address, REGTEST.signature, 'mainnet')).toBe(false)
  })

  it("refuses an address of another network, even for the right key", () => {
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, REGTEST.signature, 'mainnet')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, MAINNET.address, MAINNET.signature, 'regtest')).toBe(false)
  })

  it("refuses a flipped bit in the signature, a wrong header, a wrong length and a non-canonical encoding", () => {
    const raw = Buffer.from(REGTEST.signature, 'base64')
    const flip = (i: number) => { const c = Buffer.from(raw); c[i] = c[i]! ^ 1; return c.toString('base64') }
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, flip(40), 'regtest')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, flip(0), 'regtest')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, raw.subarray(0, 64).toString('base64'), 'regtest')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, REGTEST.address, REGTEST.signature.replace(/=+$/, ''), 'regtest')).toBe(false)
  })

  it("refuses an uppercase address, a legacy address, an empty or overlong message and garbage, without throwing", () => {
    expect(verifyBitcoinMessage(MESSAGE, MAINNET.address.toUpperCase(), MAINNET.signature, 'mainnet')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', MAINNET.signature, 'mainnet')).toBe(false)
    expect(verifyBitcoinMessage('', MAINNET.address, MAINNET.signature, 'mainnet')).toBe(false)
    expect(verifyBitcoinMessage('x'.repeat(1001), MAINNET.address, MAINNET.signature, 'mainnet')).toBe(false)
    expect(verifyBitcoinMessage(MESSAGE, 'not-an-address', 'not base64 !!', 'mainnet')).toBe(false)
  })
})
