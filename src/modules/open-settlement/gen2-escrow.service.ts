/**
 * Gen-2 Taproot escrow (MULTISIG_TAPROOT), regtest candidate: key registration, the policy the node builds, each
 * role's key possession, each party's descriptor confirmation, the deposit offer and binding, and each party's payout
 * destination authorization.
 *
 * The node derives everything from the five per-escrow account xpubs it recorded: it never takes a policy, address or
 * internal key from a client. A deposit address is offered only after all five roles proved possession of their key
 * (each proof bound to the network, escrow, policy version, role, key and a single-use nonce), both parties returned the checksum of the descriptor they saved, and the client's own derivation matches the node's.
 * Creation is gated in gen2-gate.ts; an escrow that already exists keeps its whole lifecycle regardless of the flag.
 * The arbitrators are the operators fixed by the escrow's signed commitment pair, never the current configuration.
 */
import { randomBytes } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { redis } from '../../common/redis'
import { atomicConsume } from '../../common/redis/atomic-consume'
import { GEN2_SIGNET, assertGen2Network, gen2Network, gen2OperatorsOfPair } from './gen2-gate'
import { assertPairRolesClear } from './role-conflict'
import { assertFundingOpen } from '../../common/funding-gate'
import { assertTradeNotCancelled } from './unilateral-revocation'
import { config } from '../../config'
import { AppError, EscrowError, ForbiddenError, NotFoundError, ValidationError } from '../../common/errors'
import { btcDecimalToSats } from './btc-amount'
import { amountMismatch, refundOnlyOutput } from './deposit-amount'
import { assertGen2AmountViable } from './gen2-floor'
import { fetchAddressUtxos, fetchBlockHashAtHeight, fetchChainTipHeight, fetchTransactionConfirmationStatus, fetchTransactionHex, fetchTransactionOutput, outpointsClaimedByOtherEscrows, type RecordedOutpoint } from './multisig.provider'
import {
  buildGen2Policy, gen2AccountKeyId, gen2EscrowFromPolicy, gen2PossessionRequest, gen2PossessionMessage,
  verifyGen2KeyPossession, deviceAddressMatchesGen2Escrow, gen2DestinationMessage, gen2DestinationRequest, verifyGen2Destination,
  gen2PublicPolicy, gen2PublicPolicyV2, gen2LeafKeysInOrder, gen2KeyProofRequest, verifyGen2KeyProof, gen2KeyProofSignatureValid, gen2KeyRoundSigningRequest,
  gen2DepositOutpoint, gen2PossessionSigningRequest, gen2DestinationSigningRequest,
  type Gen2Escrow, type Gen2Role, type Gen2PublicPolicy, type Gen2KeyProofFields,
} from './gen2-btc'

export const GEN2_ROLES: readonly Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const PARTY_ROLES = ['BUYER', 'SELLER'] as const
type PartyRole = (typeof PARTY_ROLES)[number]
const CHALLENGE_TTL_SECONDS = 600
const challengeKey = (challenge: string) => `gen2:possession:${challenge}`
const keyChallengeKey = (challenge: string) => `gen2:leaf-key:${challenge}`
// A round has its own prefix: a single-key challenge never answers a round, nor the reverse.
const keyRoundKey = (challenge: string) => `gen2:leaf-key-round:${challenge}`

const network = gen2Network

/**
 * On the signet rehearsal, the explorer's genesis is checked against the public signet's before any Gen-2 operation
 * (keys, proofs, address, destination, spend). The explorer is this node's one chain source; the configuration is not a
 * second, independent one. Unreachable or another chain: refused, no fallback.
 */
export async function assertGen2Chain(): Promise<void> {
  if (gen2Network() !== 'signet') return
  let genesis: string
  try { genesis = await fetchBlockHashAtHeight(0) } catch (e) {
    throw new EscrowError(`Gen-2 signet rehearsal: the explorer's chain could not be confirmed (${(e as Error).message}); nothing done.`, 'DISABLED')
  }
  if (genesis !== GEN2_SIGNET.genesisHash) throw new EscrowError('Gen-2 signet rehearsal: the explorer does not serve the public signet (another genesis block); nothing done.', 'DISABLED')
}

export async function loadEscrow(escrowId: string) {
  assertGen2Network()
  await assertGen2Chain()
  const escrow = await prisma.escrow.findUnique({ where: { id: escrowId }, include: { trade: { select: { buyerId: true, sellerId: true, status: true } } } })
  if (!escrow) throw new NotFoundError('Escrow', escrowId)
  if (escrow.type !== 'MULTISIG_TAPROOT') throw new EscrowError(`Escrow ${escrowId} is not a Gen-2 Taproot escrow.`)
  return escrow
}

/** A cancelled trade takes no new deposit; the policy, policy-confirmation and possession answers say so. */
export const tradeCancelled = (escrow: { trade: { status: string } }): boolean => escrow.trade.status === 'CANCELLED'

/** Registering a key (the last one creates the address) and cancelling the trade take the same lock, so one always sees the other. */
type KeyedEscrow = { id: string; tradeId: string; commitmentPairId: string | null; trade: { buyerId: string; sellerId: string } }
async function lockForKeys(tx: Prisma.TransactionClient, escrow: KeyedEscrow): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${escrow.id})::bigint)`
  await assertTradeNotCancelled(tx, escrow.tradeId)
  if ((await tx.escrow.findUnique({ where: { id: escrow.id }, select: { status: true } }))?.status !== 'CREATED') throw new EscrowError(`Escrow ${escrow.id} no longer accepts keys.`)
  await assertPairRolesClear(escrow.commitmentPairId, escrow.trade, tx) // the last key creates the address
}

/** Who may act for a role: the trade's buyer/seller, or the operator at that position in the escrow's signed pair. */
export async function assertActsFor(escrow: { commitmentPairId: string | null; trade: { buyerId: string; sellerId: string } }, role: Gen2Role, participantId: string): Promise<void> {
  const expected =
    role === 'BUYER' ? escrow.trade.buyerId
    : role === 'SELLER' ? escrow.trade.sellerId
    : (await gen2OperatorsOfPair(escrow.commitmentPairId))[Number(role.slice(-1)) - 1]
  if (!expected || expected !== participantId) throw new ForbiddenError(`Not the ${role} of this escrow.`)
}

function asRole(role: string, allowed: readonly string[]): Gen2Role {
  if (!allowed.includes(role)) throw new ValidationError(`role must be one of ${allowed.join(', ')}`)
  return role as Gen2Role
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'

/**
 * Records a role's per-escrow account xpub. One per role, write-once; the same key material is refused for any other
 * escrow or role. When the fifth key arrives the node builds the policy (@5 computed) and records it.
 */
export async function registerGen2AccountKey(escrowId: string, roleInput: string, participantId: string, accountXpub: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  const escrow = await loadEscrow(escrowId)
  // The account-xpub registration (policy version 1) stays a regtest path; version 2 needs no account xpub.
  if (network() !== 'regtest') throw new EscrowError('The account-key registration is for regtest only.')
  await assertActsFor(escrow, role, participantId)
  if (escrow.status !== 'CREATED') throw new EscrowError(`Escrow ${escrowId} no longer accepts keys (status ${escrow.status}).`)
  let keyId: string
  try {
    keyId = gen2AccountKeyId(accountXpub, network())
  } catch {
    throw new ValidationError(`accountXpub is not a public extended key for ${network()}`)
  }
  try {
    return await prisma.$transaction(async (tx) => {
      // One registration per escrow at a time: two concurrent last keys would each see four and the policy would never
      // be built (keys are write-once). The escrow lock serializes them; the second sees five and builds it.
      await lockForKeys(tx, escrow)
      if (await tx.gen2EscrowLeafKey.count({ where: { escrowId } })) throw new EscrowError(`Escrow ${escrowId} registers its keys without account keys: one version per escrow.`)
      await tx.gen2EscrowKey.create({ data: { escrowId, role, participantId, accountXpub, keyId } })
      const keys = await tx.gen2EscrowKey.findMany({ where: { escrowId } })
      if (keys.length < GEN2_ROLES.length) return { escrowId, role, policy: null }
      const by = (r: Gen2Role) => keys.find((k) => k.role === r)!.accountXpub
      const policy = buildGen2Policy({ buyer: by('BUYER'), seller: by('SELLER'), arbiters: [by('ARBITER_1'), by('ARBITER_2'), by('ARBITER_3')] }, network())
      const out = gen2EscrowFromPolicy(policy, network())
      await tx.gen2EscrowPolicy.create({
        data: { escrowId, network: network(), template: policy.template, keys: policy.keys, descriptorChecksum: out.descriptor.slice(-8), address: out.address, outputScript: out.outputScript },
      })
      return { escrowId, role, policy }
    })
  } catch (e) {
    if (isUniqueViolation(e)) throw new EscrowError('This key is already registered: one per role, and a key never serves two escrows or roles.')
    if (e instanceof Error && /^gen2 policy: /.test(e.message)) throw new ValidationError(e.message)
    throw e
  }
}

type LoadedPolicy = { escrow: Gen2Escrow; checksum: string; policy: { template: string; keys: string[] } | Gen2PublicPolicy; publicPolicy: Gen2PublicPolicy; version: 1 | 2 }

export async function loadPolicyEscrow(escrowId: string): Promise<LoadedPolicy> {
  assertGen2Network()
  const row = await prisma.gen2EscrowPolicy.findUnique({ where: { escrowId } })
  if (!row) {
    const v2 = await prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId } })
    if (!v2) throw new EscrowError(`Escrow ${escrowId} has no Gen-2 policy yet: every key must be registered first.`)
    if (v2.network !== network()) throw new EscrowError(`Escrow ${escrowId} was built for ${v2.network}, not ${network()}.`)
    // @5 and the ten leaf keys in leaf order; everything else is rebuilt from them and compared, never repaired.
    const [b0, s0, b2, a10, a20, a30, s2, a12, a22, a32] = v2.leafKeys
    const pub = gen2PublicPolicyV2(network(), { buyer: [b0, b2], seller: [s0, s2], arbiters: [[a10, a12], [a20, a22], [a30, a32]] })
    if (pub.internalXpub !== v2.internalXpub || pub.outputScript !== v2.outputScript || pub.policyVersion !== v2.policyVersion || pub.descriptor !== v2.descriptor || pub.address !== v2.address) {
      throw new EscrowError(`Escrow ${escrowId}: the recorded output does not match its policy.`)
    }
    // The proof messages read the leaf keys, leaves, output and the policy id (after '#').
    const escrow: Gen2Escrow = { descriptor: `#${pub.policyVersion}`, address: pub.address, outputScript: pub.outputScript, internalKey: pub.internalKey, leaves: pub.leaves, derivedKeys: { ...pub.derivedKeys, internal: pub.internalKey } }
    return { escrow, checksum: pub.publicDescriptorChecksum, policy: pub, publicPolicy: pub, version: 2 }
  }
  if (row.network !== network()) throw new EscrowError(`Escrow ${escrowId} was built for ${row.network}, not ${network()}.`)
  const policy = { template: row.template, keys: row.keys }
  const escrow = gen2EscrowFromPolicy(policy, network())
  // The recorded derivation must still be what the policy derives; anything else is refused, never repaired.
  if (escrow.outputScript !== row.outputScript || escrow.descriptor.slice(-8) !== row.descriptorChecksum) {
    throw new EscrowError(`Escrow ${escrowId}: the recorded output does not match its policy.`)
  }
  return { escrow, checksum: row.descriptorChecksum, policy, publicPolicy: gen2PublicPolicy(policy, network()), version: 1 }
}

// ---------------------------------------------------------------------------------------------------------------
// Policy version 2: each role registers its two x-only leaf keys (slot 0 and slot 2), each with a registration proof
// on its own one-key leaf, before the policy exists. No account xpub. The tenth key builds the policy.

const slotOf = (slot: unknown): 0 | 2 => {
  if (slot !== 0 && slot !== 2) throw new ValidationError('slot must be 0 or 2')
  return slot
}

/** Issues a single-use challenge for one leaf key, and the proof its holder signs. */
export async function issueGen2LeafKeyChallenge(escrowId: string, roleInput: string, participantId: string, slotInput: unknown, key: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  const slot = slotOf(slotInput)
  const escrow = await loadEscrow(escrowId)
  await assertActsFor(escrow, role, participantId)
  if (escrow.status !== 'CREATED') throw new EscrowError(`Escrow ${escrowId} no longer accepts keys (status ${escrow.status}).`)
  if (await prisma.gen2EscrowKey.count({ where: { escrowId } })) throw new EscrowError(`Escrow ${escrowId} registers its keys with account keys: one version per escrow.`)
  const challenge = randomBytes(32).toString('hex')
  const fields: Gen2KeyProofFields = { network: network(), escrowId, role, slot, key: String(key).toLowerCase(), challenge }
  let request: ReturnType<typeof gen2KeyProofRequest>
  try {
    request = gen2KeyProofRequest(fields)
  } catch (e) {
    throw new ValidationError(String((e as Error).message).replace(/^gen2 key proof: /, ''))
  }
  await redis.set(keyChallengeKey(challenge), JSON.stringify({ escrowId, role, slot, key: fields.key, network: network() }), 'EX', CHALLENGE_TTL_SECONDS)
  const { toSign: _t, ...shown } = request
  void _t
  return { ...fields, ...shown, expiresInSeconds: CHALLENGE_TTL_SECONDS }
}

/**
 * Verifies and records one leaf key with its registration proof; the challenge is consumed only by a valid signature.
 * When the tenth key arrives the node builds the version-2 policy (the ten keys must differ) and records it.
 */
export async function submitGen2LeafKey(escrowId: string, roleInput: string, participantId: string, slotInput: unknown, key: string, challenge: string, signatureHex: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  const slot = slotOf(slotInput)
  const escrow = await loadEscrow(escrowId)
  await assertActsFor(escrow, role, participantId)
  if (escrow.status !== 'CREATED') throw new EscrowError(`Escrow ${escrowId} no longer accepts keys (status ${escrow.status}).`)
  const fields: Gen2KeyProofFields = { network: network(), escrowId, role, slot, key: String(key).toLowerCase(), challenge: String(challenge) }
  const consume = async () => {
    const raw = await atomicConsume(keyChallengeKey(fields.challenge))
    if (!raw) return false
    const c = JSON.parse(raw) as { escrowId: string; role: string; slot: number; key: string; network: string }
    return c.escrowId === escrowId && c.role === role && c.slot === slot && c.key === fields.key && c.network === fields.network
  }
  if (!(await verifyGen2KeyProof(fields, String(signatureHex), consume))) {
    throw new ValidationError('Key registration proof refused: wrong signature, or an unknown, used or expired challenge.')
  }
  const r = await recordLeafKeys(escrow, role, participantId, [{ slot, key: fields.key, challenge: fields.challenge, signature: String(signatureHex) }])
  return { escrowId, role, slot, policy: r.policy }
}

/**
 * Records proved leaf keys of one role in one transaction; when the tenth arrives the node builds the version-2 policy
 * (the ten keys must differ) and records it.
 */
async function recordLeafKeys(escrow: KeyedEscrow, role: Gen2Role, participantId: string, rows: { slot: 0 | 2; key: string; challenge: string; signature: string }[]) {
  const escrowId = escrow.id
  try {
    return await prisma.$transaction(async (tx) => {
      // Same serialization as the account-key registration: the tenth key sees all ten and builds the policy once.
      await lockForKeys(tx, escrow)
      if (await tx.gen2EscrowKey.count({ where: { escrowId } })) throw new EscrowError(`Escrow ${escrowId} registers its keys with account keys: one version per escrow.`)
      for (const r of rows) await tx.gen2EscrowLeafKey.create({ data: { escrowId, role, slot: r.slot, participantId, key: r.key, challenge: r.challenge, signature: r.signature } })
      const keys = await tx.gen2EscrowLeafKey.findMany({ where: { escrowId } })
      if (keys.length < GEN2_ROLES.length * 2) return { policy: null }
      const at = (r: Gen2Role, s: 0 | 2) => keys.find((k) => k.role === r && k.slot === s)!.key
      const pair = (r: Gen2Role): [string, string] => [at(r, 0), at(r, 2)]
      const pub = gen2PublicPolicyV2(network(), { buyer: pair('BUYER'), seller: pair('SELLER'), arbiters: [pair('ARBITER_1'), pair('ARBITER_2'), pair('ARBITER_3')] })
      await tx.gen2EscrowPublicPolicy.create({
        data: { escrowId, network: network(), internalXpub: pub.internalXpub, leafKeys: gen2LeafKeysInOrder(pub.derivedKeys), descriptor: pub.descriptor, policyVersion: pub.policyVersion, address: pub.address, outputScript: pub.outputScript },
      })
      return { policy: pub }
    })
  } catch (e) {
    if (isUniqueViolation(e)) throw new EscrowError('This key is already registered: one per role and slot, and a key never serves twice.')
    if (e instanceof Error && /^gen2 public policy: /.test(e.message)) throw new ValidationError(e.message)
    throw e
  }
}

/**
 * Opens a key registration round for a role: one challenge per slot, single-use together, bound to this network,
 * escrow and role, and expiring. The request carries no key: the role's signer answers with its own two leaf keys and
 * a proof for each.
 */
export async function issueGen2LeafKeyRound(escrowId: string, roleInput: string, participantId: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  const escrow = await loadEscrow(escrowId)
  await assertActsFor(escrow, role, participantId)
  if (escrow.status !== 'CREATED') throw new EscrowError(`Escrow ${escrowId} no longer accepts keys (status ${escrow.status}).`)
  if (await prisma.gen2EscrowKey.count({ where: { escrowId } })) throw new EscrowError(`Escrow ${escrowId} registers its keys with account keys: one version per escrow.`)
  const challenges: [string, string] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')]
  await redis.set(keyRoundKey(challenges[0]), JSON.stringify({ escrowId, role, network: network(), challenges }), 'EX', CHALLENGE_TTL_SECONDS)
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000).toISOString()
  // Without returnTo: the Market adds its own page; the signer returns only to the addresses its build allows.
  const request = gen2KeyRoundSigningRequest({ network: network(), escrowId, role, challenges }, { expiresAt })
  return { network: network(), escrowId, role, challenges, expiresInSeconds: CHALLENGE_TTL_SECONDS, request }
}

/**
 * Records a round's answer: both proofs must verify for this network, escrow, role and round before the round is
 * consumed, and it is consumed once (of two answers at the same time, one wins). Unknown, used or expired: refused.
 */
export async function submitGen2LeafKeyRound(escrowId: string, roleInput: string, participantId: string, challengesInput: unknown, keysInput: unknown, signaturesInput: unknown) {
  const role = asRole(roleInput, GEN2_ROLES)
  const escrow = await loadEscrow(escrowId)
  await assertActsFor(escrow, role, participantId)
  if (escrow.status !== 'CREATED') throw new EscrowError(`Escrow ${escrowId} no longer accepts keys (status ${escrow.status}).`)
  const challenges = Array.isArray(challengesInput) ? challengesInput.map(String) : []
  const keys = Array.isArray(keysInput) ? keysInput.map((k) => String(k).toLowerCase()) : []
  const signatures = Array.isArray(signaturesInput) ? signaturesInput.map(String) : []
  if (challenges.length !== 2 || keys.length !== 2 || signatures.length !== 2 || keys[0] === keys[1]) throw new ValidationError('A round answer is two different keys, slot 0 then slot 2, each with its proof.')
  const slots = [0, 2] as const
  const refused = 'Key registration round refused: wrong signature, or an unknown, used or expired round.'
  if (!slots.every((slot, i) => gen2KeyProofSignatureValid({ network: network(), escrowId, role, slot, key: keys[i], challenge: challenges[i] }, signatures[i]))) throw new ValidationError(refused)
  const raw = await atomicConsume(keyRoundKey(challenges[0]))
  if (!raw) throw new ValidationError(refused)
  const c = JSON.parse(raw) as { escrowId: string; role: string; network: string; challenges: string[] }
  if (c.escrowId !== escrowId || c.role !== role || c.network !== network() || c.challenges?.[1] !== challenges[1]) throw new ValidationError(refused)
  const r = await recordLeafKeys(escrow, role, participantId, slots.map((slot, i) => ({ slot, key: keys[i], challenge: challenges[i], signature: signatures[i] })))
  return { escrowId, role, policyBuilt: r.policy !== null }
}

/** Issues a single-use possession nonce for a role (party or operator), and what its device must sign. */
export async function issueGen2PossessionChallenge(escrowId: string, roleInput: string, participantId: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  const row = await loadEscrow(escrowId)
  await assertActsFor(row, role, participantId)
  const { escrow, checksum, publicPolicy } = await loadPolicyEscrow(escrowId)
  const challenge = randomBytes(32).toString('hex')
  const fields = { network: network(), escrowId, role, challenge }
  await redis.set(challengeKey(challenge), JSON.stringify({ escrowId, role, network: network(), policy: checksum }), 'EX', CHALLENGE_TTL_SECONDS)
  const { input, opReturnNote } = gen2PossessionRequest(fields, escrow)
  // The same proof as a request for the participant's signer (public policy only, no return address: the Market adds its page).
  const request = gen2PossessionSigningRequest(fields, publicPolicy, { expiresAt: new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000).toISOString() })
  return { ...fields, message: gen2PossessionMessage(fields, escrow), input, opReturnNote, expiresInSeconds: CHALLENGE_TTL_SECONDS, request, tradeCancelled: tradeCancelled(row) }
}

/** Verifies and records a role's possession proof; the nonce is consumed only by a valid signature. */
export async function submitGen2Possession(escrowId: string, roleInput: string, participantId: string, challenge: string, signatureHex: string) {
  const role = asRole(roleInput, GEN2_ROLES)
  await assertActsFor(await loadEscrow(escrowId), role, participantId)
  const { escrow, checksum } = await loadPolicyEscrow(escrowId)
  const fields = { network: network(), escrowId, role, challenge: String(challenge) }
  const consume = async () => {
    const raw = await atomicConsume(challengeKey(fields.challenge))
    if (!raw) return false
    const c = JSON.parse(raw) as { escrowId: string; role: string; network: string; policy?: string }
    return c.escrowId === escrowId && c.role === role && c.network === fields.network && c.policy === checksum
  }
  if (!(await verifyGen2KeyPossession(fields, String(signatureHex), escrow, consume))) {
    throw new ValidationError('Key possession proof refused: wrong signature, or an unknown, used or expired challenge.')
  }
  try {
    await prisma.gen2KeyPossession.create({ data: { escrowId, role, challenge: fields.challenge, signature: String(signatureHex) } })
  } catch (e) {
    if (isUniqueViolation(e)) throw new EscrowError(`The ${role} key possession of escrow ${escrowId} is already recorded.`)
    throw e
  }
  return { escrowId, role, verified: true }
}

/**
 * S4: a party returns the checksum of the descriptor it saved; accepted only after its possession and when it matches.
 * The checksum is of the account-key descriptor, or (publicDescriptorChecksum) of the public descriptor a party holds
 * without any account key. Either confirms the same policy, recorded by its policy id.
 */
export async function confirmGen2Descriptor(escrowId: string, roleInput: string, participantId: string, descriptorChecksum: string | undefined, publicDescriptorChecksum?: string) {
  const role = asRole(roleInput, PARTY_ROLES) as PartyRole
  await assertActsFor(await loadEscrow(escrowId), role, participantId)
  const { checksum, publicPolicy } = await loadPolicyEscrow(escrowId)
  if (!(await prisma.gen2KeyPossession.findUnique({ where: { escrowId_role: { escrowId, role } } }))) {
    throw new EscrowError(`The ${role} must prove key possession before confirming the descriptor.`)
  }
  const matches = publicDescriptorChecksum !== undefined
    ? String(publicDescriptorChecksum) === publicPolicy.publicDescriptorChecksum
    : String(descriptorChecksum) === checksum
  if (!matches) throw new ValidationError('The descriptor checksum does not match this escrow: the saved file is not this escrow\'s.')
  try {
    await prisma.gen2DescriptorConfirmation.create({ data: { escrowId, role, descriptorChecksum: checksum } })
  } catch (e) {
    if (!isUniqueViolation(e)) throw e
  }
  return { escrowId, role, confirmed: true }
}

/** The policy escrow, once every proof a deposit needs is recorded; otherwise refused. */
async function assertDepositReady(escrowId: string) {
  const policy = await loadPolicyEscrow(escrowId)
  const [possessions, confirmations] = await Promise.all([
    prisma.gen2KeyPossession.findMany({ where: { escrowId } }),
    prisma.gen2DescriptorConfirmation.findMany({ where: { escrowId } }),
  ])
  for (const role of GEN2_ROLES) {
    if (!possessions.some((p) => p.role === role)) throw new EscrowError(`No deposit yet: the ${role} has not proved key possession.`)
  }
  for (const role of PARTY_ROLES) {
    if (!confirmations.some((c) => c.role === role && c.descriptorChecksum === policy.checksum)) throw new EscrowError(`No deposit yet: the ${role} has not confirmed the descriptor.`)
  }
  return policy
}

/**
 * Before a deposit address is issued: the escrow's amount must still clear the floor at the current fee estimate
 * (gen2-floor.ts), or no address is given and the reason says why. Only the issuing paths call this; a funding already
 * bound never does, and binding a deposit (gen2LockFunds) never does either: money already sent is always recorded.
 */
export async function assertDepositViable(escrow: { txLockId?: string | null; lockedAmount: unknown }, addressPaid: boolean): Promise<void> {
  if (escrow.txLockId || addressPaid) return // never held back once the deposit is sent (exact amount, detected, confirmed or bound)
  await assertGen2AmountViable(btcDecimalToSats(String(escrow.lockedAmount)), 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT')
}

/** Paid = exactly one output of exactly the escrow amount (sats); dust, another value or two such outputs (ambiguous) do not count. */
export function paysEscrowAmount(values: number[], expectedSats: number): boolean {
  return values.filter((v) => v === expectedSats).length === 1
}

/** Whether the address is paid now (paysEscrowAmount), confirmed or not; false when the explorer fails, so the floor still applies. */
export async function addressIsPaid(address: string, expectedSats: number): Promise<boolean> {
  try {
    return paysEscrowAmount((await fetchAddressUtxos(address)).map((u) => u.value), expectedSats)
  } catch {
    return false
  }
}

/** The deposit address once assertDepositReady passes (the same rule, read without throwing); null before. */
export async function gen2DepositAddress(escrowId: string): Promise<string | null> {
  try {
    return (await assertDepositReady(escrowId)).escrow.address
  } catch (e) {
    if (e instanceof EscrowError) return null
    throw e
  }
}

/**
 * D1: the escrow's funding is one exact outpoint. Exactly one confirmed, unclaimed UTXO at the policy's address pays the
 * trade amount (the fee is zero on this rail), its transaction output is checked for the policy's script and that
 * value, and it has the required depth. Anything else (none, another value, several) is refused, never picked.
 * `only`: read that output, and no other one, under the same rules. `anyAmount` (with `only`, for a cancelled trade): read
 * it at its real value, to be refunded only.
 */
export async function gen2LockFunds(escrow: { id: string; tradeId: string; lockedAmount: unknown; snapshotProtocolFeeRate?: unknown }, only?: RecordedOutpoint, anyAmount = false) {
  if (escrow.snapshotProtocolFeeRate != null && !new Prisma.Decimal(String(escrow.snapshotProtocolFeeRate)).isZero()) {
    throw new EscrowError(`Escrow ${escrow.id}: a Gen-2 escrow commits to a zero fee; a positive rate never funds it.`)
  }
  await assertGen2Chain() // the deposit is read from the explorer: on signet, it must serve the public signet first
  const { escrow: policy } = await assertDepositReady(escrow.id)
  const address = policy.address
  const expected = btcDecimalToSats(String(escrow.lockedAmount))
  const utxos = await fetchAddressUtxos(address)
  const confirmed = utxos.filter((u) => u.status.confirmed && (!only || (u.txid === only.txid && u.vout === only.vout)))
  const claimed = await outpointsClaimedByOtherEscrows(confirmed, escrow.tradeId)
  const unclaimed = confirmed.filter((u) => !claimed.has(`${u.txid}:${u.vout}`))
  const exact = unclaimed.filter((u) => u.value === expected)
  if (exact.length > 1) {
    throw new AppError(`${exact.length} UTXOs at ${address} each pay ${expected} sats: refusing to choose one.`, 409, 'FUNDING_AMBIGUOUS',
      { address, outpoints: exact.map((u) => ({ txid: u.txid, vout: u.vout, sats: u.value })) })
  }
  const refundOnly = exact.length === 0 && !!only && anyAmount
  if (exact.length === 0 && !refundOnly) {
    if (unclaimed.length > 0) throw amountMismatch(address, expected, unclaimed)
    throw new EscrowError(`No funding UTXO of EXACTLY ${expected} sats found at ${address} yet.`)
  }
  const funding = refundOnly ? refundOnlyOutput(address, expected, utxos, unclaimed) : exact[0]
  const output = await fetchTransactionOutput(funding.txid, funding.vout)
  if (!output || output.scriptpubkey.toLowerCase() !== policy.outputScript || output.value !== funding.value) {
    throw new AppError(`Funding ${funding.txid}:${funding.vout} does not pay this escrow's script with ${funding.value} sats.`, 409, 'FUNDING_SCRIPT_MISMATCH')
  }
  const depth = await gen2FundingDepth(funding.txid)
  if (depth.depth < config.multisig.requiredConfirmations) {
    throw new EscrowError(`Funding ${funding.txid}:${funding.vout} has ${depth.depth} of the required ${config.multisig.requiredConfirmations} confirmation(s).`)
  }
  return {
    txId: funding.txid, vout: funding.vout, address, fundedAmount: funding.value, ...(refundOnly ? { refundOnly: true as const } : {}),
    ...(depth.blockHeight !== null ? { confirmedAtHeight: depth.blockHeight } : {}),
    ...(depth.tipHeight !== null ? { tipHeightAtObservation: depth.tipHeight } : {}),
  }
}

/** Confirmation depth of a transaction now (0 when unconfirmed or gone). Read again before any spend is finalized. */
export async function gen2FundingDepth(txid: string): Promise<{ depth: number; blockHeight: number | null; tipHeight: number | null }> {
  const status = await fetchTransactionConfirmationStatus(txid)
  if (!status.confirmed || status.blockHeight === null) return { depth: 0, blockHeight: null, tipHeight: null }
  const tipHeight = await fetchChainTipHeight()
  return { depth: tipHeight - status.blockHeight + 1, blockHeight: status.blockHeight, tipHeight }
}

/**
 * The deposit address, offered only when both parties proved possession and confirmed the descriptor, and the
 * requesting party's own derivation (clientAddress) pays the same script. A mismatch offers nothing.
 */
export async function gen2DepositOffer(escrowId: string, participantId: string, clientAddress: string) {
  assertFundingOpen('deposit address') // the same gate as a MULTISIG deposit address
  const escrowRow = await loadEscrow(escrowId)
  if (participantId !== escrowRow.trade.buyerId && participantId !== escrowRow.trade.sellerId) throw new ForbiddenError('Not a party of this escrow.')
  if (!escrowRow.txLockId) await assertTradeNotCancelled(prisma, escrowRow.tradeId)
  const { escrow, checksum } = await assertDepositReady(escrowId)
  await assertDepositViable(escrowRow, await addressIsPaid(escrow.address, btcDecimalToSats(String(escrowRow.lockedAmount))))
  if (!deviceAddressMatchesGen2Escrow(String(clientAddress), escrow, network())) {
    throw new EscrowError('No deposit: your derivation of the escrow address differs from the node\'s. Do not send funds.')
  }
  return { escrowId, address: escrow.address, descriptorChecksum: checksum }
}

/** What a party's device signs to authorize its payout address; offered only once the escrow's funding is bound. */
async function destinationFields(escrowId: string, roleInput: string, participantId: string, address: string) {
  const role = asRole(roleInput, PARTY_ROLES) as PartyRole
  const row = await loadEscrow(escrowId)
  await assertActsFor(row, role, participantId)
  if (!row.txLockId || row.txLockVout === null || row.txLockVout === undefined) throw new EscrowError(`Escrow ${escrowId} has no bound funding yet: a destination is authorized for the funded outpoint only.`)
  const { escrow, publicPolicy } = await loadPolicyEscrow(escrowId)
  return { escrow, publicPolicy, fields: { network: network(), escrowId, role, funded: { txid: row.txLockId, vout: row.txLockVout }, address: String(address) } }
}

/** D3: what the party's device signs for this address. The address cannot be changed once authorized. */
export async function gen2DestinationRequestFor(escrowId: string, roleInput: string, participantId: string, address: string) {
  const { escrow, publicPolicy, fields } = await destinationFields(escrowId, roleInput, participantId, address)
  let message: string
  try {
    message = gen2DestinationMessage(fields, escrow)
  } catch (e) {
    throw new ValidationError(String((e as Error).message).replace(/^gen2 destination: /, ''))
  }
  const { input, opReturnNote } = gen2DestinationRequest(fields, escrow)
  const request = gen2DestinationSigningRequest(fields, publicPolicy, { expiresAt: new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000).toISOString() })
  return { ...fields, message, input, opReturnNote, final: true, request }
}

/** D3: verifies and records a party's destination authorization. Write-once: a second one is refused, never replaced. */
export async function submitGen2Destination(escrowId: string, roleInput: string, participantId: string, address: string, signatureHex: string) {
  const { escrow, fields } = await destinationFields(escrowId, roleInput, participantId, address)
  if (!verifyGen2Destination(fields, String(signatureHex), escrow)) throw new ValidationError('Destination authorization refused: the signature does not authorize this address for this escrow\'s funded outpoint.')
  try {
    await prisma.gen2DestinationAuthorization.create({ data: { escrowId, role: fields.role, fundingTxid: fields.funded.txid, fundingVout: fields.funded.vout, address: fields.address, signature: String(signatureHex) } })
  } catch (e) {
    if (isUniqueViolation(e)) throw new EscrowError(`The ${fields.role} payout destination of escrow ${escrowId} is already authorized; it cannot be changed.`)
    throw e
  }
  return { escrowId, role: fields.role, address: fields.address, funded: fields.funded, authorized: true }
}
