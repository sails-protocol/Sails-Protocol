/**
 * Console passkeys (#885): the only place that talks to @simplewebauthn/server, and the only place that reads the
 * relying-party configuration. Passkeys are bound to CONSOLE_RP_ID and CONSOLE_ORIGIN, so a response signed for another
 * site, or an assertion without user verification, is refused by the library.
 */
import { randomBytes } from 'crypto'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { redis } from '../../common/redis'
import { atomicConsume } from '../../common/redis/atomic-consume'
import { config } from '../../config'
import { AppError } from '../../common/errors'

const CHALLENGE_PREFIX = 'console:challenge:'
const CHALLENGE_TTL_SECONDS = 300

export function relyingParty(): { rpID: string; origin: string } {
  const { rpId, origin } = config.console
  const host = (() => { try { return new URL(origin).hostname } catch { return '' } })()
  const secure = !config.isProduction || origin.startsWith('https://')
  // The rpId must be the origin's own host or a parent domain of it (WebAuthn registrable-suffix rule).
  if (!rpId || !host || !secure || !(host === rpId || host.endsWith(`.${rpId}`))) {
    throw new AppError('The Console is not configured on this node', 503, 'CONSOLE_UNCONFIGURED')
  }
  return { rpID: rpId, origin }
}

export type ChallengeRecord =
  | { kind: 'register'; challenge: string; tokenHash: string; displayName: string }
  | { kind: 'login'; challenge: string }
  | { kind: 'wallet'; accountId: string; grantId: string; asset: string; network: string; address: string; operation: 'LINK' | 'REPLACE'; message: string }

/** One use only: the Redis read and delete are one atomic step, so a replayed or raced challengeId finds nothing. */
export async function storeChallenge(record: ChallengeRecord): Promise<string> {
  const id = randomBytes(16).toString('hex')
  await redis.set(`${CHALLENGE_PREFIX}${id}`, JSON.stringify(record), 'EX', CHALLENGE_TTL_SECONDS)
  return id
}

export async function takeChallenge(id: string): Promise<ChallengeRecord | null> {
  const raw = await atomicConsume(`${CHALLENGE_PREFIX}${id}`)
  return raw ? (JSON.parse(raw) as ChallengeRecord) : null
}

export async function registrationOptions(displayName: string) {
  const { rpID } = relyingParty()
  return generateRegistrationOptions({
    rpName: 'Sails Console',
    rpID,
    userName: displayName,
    userID: randomBytes(32),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  })
}

export async function checkRegistration(response: any, expectedChallenge: string) {
  const { rpID, origin } = relyingParty()
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  })
  return result.verified && result.registrationInfo ? result.registrationInfo.credential : null
}

export async function loginOptions() {
  const { rpID } = relyingParty()
  return generateAuthenticationOptions({ rpID, userVerification: 'required' })
}

export async function checkLogin(
  response: any,
  expectedChallenge: string,
  stored: { credentialId: string; publicKey: Uint8Array; counter: number; transports: string[] },
) {
  const { rpID, origin } = relyingParty()
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: { id: stored.credentialId, publicKey: new Uint8Array(stored.publicKey), counter: stored.counter, transports: stored.transports as any },
    requireUserVerification: true,
  })
  return result.verified ? result.authenticationInfo.newCounter : null
}
