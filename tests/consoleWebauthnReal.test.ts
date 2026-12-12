// Sails Console passkeys (#885) against the REAL @simplewebauthn/server: the relying-party binding our wrapper hands to
// the library. A hand-built, correctly signed assertion (ES256) is accepted for the configured origin and RP ID and
// refused for another origin, another RP ID, a missing user-verification flag and a different challenge.
import { createHash, generateKeyPairSync, sign } from 'crypto'

const mockConfig = {
  isProduction: false,
  console: { rpId: 'example.test', origin: 'https://console.example.test' },
}
jest.mock('../src/config', () => ({ config: mockConfig }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async () => null }))

import { checkLogin } from '../src/modules/open-console/console.webauthn'

const b64u = (b: Buffer) => b.toString('base64url')
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
// COSE_Key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
const cosePublicKey = new Uint8Array(Buffer.concat([
  Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(jwk.x, 'base64url'),
  Buffer.from([0x22, 0x58, 0x20]), Buffer.from(jwk.y, 'base64url'),
]))
const stored = { credentialId: 'cred-real', publicKey: cosePublicKey, counter: 0, transports: ['internal'] }
const CHALLENGE = b64u(Buffer.from('console-challenge-0001'))

/** What an authenticator and a browser would send back for `origin` and `rpId`. */
function assertion(o: { origin?: string; rpId?: string; flags?: number; challenge?: string; counter?: number } = {}) {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: o.challenge ?? CHALLENGE, origin: o.origin ?? 'https://console.example.test', crossOrigin: false }))
  const counter = Buffer.alloc(4); counter.writeUInt32BE(o.counter ?? 1)
  const authenticatorData = Buffer.concat([createHash('sha256').update(o.rpId ?? 'example.test').digest(), Buffer.from([o.flags ?? 0x05]), counter])
  const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]), privateKey)
  return {
    id: stored.credentialId, rawId: stored.credentialId, type: 'public-key', clientExtensionResults: {},
    response: { authenticatorData: b64u(authenticatorData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature) },
  }
}

// The library either throws or reports not verified; both are a refusal (console.auth.ts maps both to one 401).
const refused = (p: Promise<number | null>) => p.then((v) => v === null, () => true)

describe("passkey assertion against the real library", () => {
  it("accepts a correctly signed assertion for the configured origin and RP ID and returns the new counter", async () => {
    expect(await checkLogin(assertion(), CHALLENGE, stored)).toBe(1)
  })

  it.each([
    ['another origin', { origin: 'https://evil.test' }],
    ['another RP ID', { rpId: 'evil.test' }],
    ['no user verification (user present only)', { flags: 0x01 }],
    ['a different challenge', { challenge: b64u(Buffer.from('another-challenge')) }],
  ])("refuses an assertion with %s", async (_name, change) => {
    expect(await refused(checkLogin(assertion(change), CHALLENGE, stored))).toBe(true)
  })

  it("refuses a counter that did not advance", async () => {
    expect(await refused(checkLogin(assertion({ counter: 5 }), CHALLENGE, { ...stored, counter: 5 }))).toBe(true)
  })
})
