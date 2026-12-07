/**
 * Console sign-in (#885): registration through an invitation, and login, both with a passkey and user verification.
 * A passkey proves control of the Console account only; it is not a wallet key and moves nothing.
 */
import { prisma } from '../../common/database'
import { AuthError, ForbiddenError } from '../../common/errors'
import { acceptInvite, sha256Hex } from './console.service'
import { createSession } from './console.session'
import { checkLogin, checkRegistration, loginOptions, registrationOptions, storeChallenge, takeChallenge } from './console.webauthn'

const REFUSED = 'Login failed'
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/** Step 1 of registration. Reads the invitation without spending it. */
export async function beginRegistration(token: string, displayName: string) {
  const tokenHash = sha256Hex(token)
  const invite = await prisma.consoleInvite.findUnique({ where: { tokenHash } })
  if (!invite || invite.usedAt || invite.expiresAt <= new Date()) throw new ForbiddenError('Invitation is not valid')
  const options = await registrationOptions(displayName)
  const challengeId = await storeChallenge({ kind: 'register', challenge: options.challenge, tokenHash, displayName })
  return { challengeId, options }
}

/** Step 2: the passkey is stored and the invitation spent in one transaction, so neither happens alone. */
export async function finishRegistration(token: string, challengeId: string, response: unknown) {
  const record = await takeChallenge(challengeId)
  if (record?.kind !== 'register' || record.tokenHash !== sha256Hex(token)) throw new ForbiddenError('Invitation is not valid')
  const credential = await checkRegistration(response, record.challenge).catch(() => null)
  if (!credential) throw new ForbiddenError('Invitation is not valid')

  const granted = await acceptInvite(token, { displayName: record.displayName }, async (tx, accountId) => {
    await tx.consolePasskey.create({
      data: {
        accountId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports ?? [],
      },
    })
  })
  return { ...(await createSession(granted.accountId, granted.grantId)), active: granted }
}

export async function beginLogin() {
  const options = await loginOptions()
  const challengeId = await storeChallenge({ kind: 'login', challenge: options.challenge })
  return { challengeId, options }
}

/**
 * A fresh assertion with user verification is what lets a session start in any role, step-up roles included.
 * Every failure answers the same, so nothing says which accounts or passkeys exist.
 */
export async function finishLogin(challengeId: string, response: any, grantId?: string) {
  const record = await takeChallenge(challengeId)
  if (record?.kind !== 'login') throw new AuthError(REFUSED)
  const passkey = typeof response?.id === 'string' ? await prisma.consolePasskey.findUnique({ where: { credentialId: response.id } }) : null
  if (!passkey) throw new AuthError(REFUSED)

  const newCounter = await checkLogin(response, record.challenge, {
    credentialId: passkey.credentialId,
    publicKey: passkey.publicKey,
    counter: passkey.counter,
    transports: passkey.transports,
  }).catch(() => null)
  if (newCounter === null) throw new AuthError(REFUSED)

  const grants = await prisma.consoleGrant.findMany({
    where: { accountId: passkey.accountId, revokedAt: null, account: { status: 'ACTIVE' }, ...(grantId ? { id: grantId } : {}) },
    orderBy: { createdAt: 'asc' },
    take: 1,
  })
  if (!grants[0]) throw new AuthError(REFUSED)
  const [grant] = grants
  // Compare-and-set on the counter: two assertions racing on one passkey cannot both win.
  const moved = await prisma.consolePasskey.updateMany({
    where: { id: passkey.id, counter: passkey.counter },
    data: { counter: newCounter, lastUsedAt: new Date() },
  })
  if (moved.count !== 1) throw new AuthError(REFUSED)

  await prisma.consoleAuditEvent.create({ data: { actorId: passkey.accountId, action: 'LOGIN', targetId: grant.id } })
  return {
    ...(await createSession(passkey.accountId, grant.id)),
    active: { grantId: grant.id, role: grant.role, scopeId: grant.scopeId },
  }
}
