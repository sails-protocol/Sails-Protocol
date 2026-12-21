/**
 * @satsails/p2p-trading-sdk — chain-neutral escrow signing envelope.
 *
 * The Market asks a party to sign an escrow decision outside the page and checks what comes back. This module knows
 * the envelope only: which chain, network label, escrow, round, operation, payload version, expiry and where to
 * return. It knows nothing of any chain's format (no asset, transaction, PSBT, script, key or address): each chain
 * module registers its own verifier, which types and checks its own payload. Registration only adds; a registered
 * chain is never replaced. An unknown envelope, chain, network, operation or payload version is a refusal, never a
 * retry in another format.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '../encoding'

/** Spends of the escrow's funds. */
export const ESCROW_SPEND_OPERATIONS = ['RELEASE', 'REFUND', 'SPLIT'] as const
/**
 * Proofs a party signs while setting up the escrow: control of its escrow key, and the payout address it authorizes.
 * Neither moves funds, neither stands for the other, and neither authorizes a spend.
 */
export const ESCROW_PROOF_OPERATIONS = ['KEY_POSSESSION', 'PAYOUT_DESTINATION'] as const
/**
 * Setup steps a party's own signer records after checking them: the escrow's policy (against its own keys) and the
 * deposit (against that policy). Neither proves a key, authorizes a payout or moves funds; the node checks both again.
 */
export const ESCROW_SETUP_OPERATIONS = ['POLICY_CONFIRMATION', 'DEPOSIT_RECORD'] as const
export const ESCROW_OPERATIONS = [...ESCROW_SPEND_OPERATIONS, ...ESCROW_PROOF_OPERATIONS, ...ESCROW_SETUP_OPERATIONS] as const
export type EscrowOperation = (typeof ESCROW_OPERATIONS)[number]

export interface EscrowSigningRequest<P = unknown> {
  envelope: 1
  /** A registered chain, e.g. 'bitcoin'. */
  chain: string
  /** A network label the chain's verifier accepts. */
  network: string
  escrowId: string
  /** The node's pending-decision id: a response only counts for this round. */
  roundId: string
  operation: EscrowOperation
  payloadVersion: number
  payload: P
  /** Where the signer returns the response; only destinations the signer itself allows are used. */
  returnTo?: string
  /** ISO 8601; the request and its response are refused after it. */
  expiresAt: string
}

export interface EscrowSigningResponse<P = unknown> {
  envelope: 1
  /** The request's escrow: tells the Market page which trade the answer is for (the digest still decides if it counts). */
  escrowId: string
  requestDigest: string
  /** 'cancelled' carries no signature and proves nothing: it never closes or changes a round. */
  status: 'signed' | 'cancelled'
  payload?: P
}

export interface ExternalSigningCheck {
  ok: boolean
  reason?: string
}

/** What a chain module registers: its networks and payload versions, and the checks of its own payload. */
export interface EscrowChainVerifier {
  networks: readonly string[]
  payloadVersions: readonly number[]
  checkPayload(request: EscrowSigningRequest): ExternalSigningCheck
  /** Hex digest of the request's payload, in the chain's own canonical form. */
  payloadDigest(request: EscrowSigningRequest): string
  /** Checks a signed response payload against the request (called only after the envelope checks passed). */
  verifySigned(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck
}

const CHAIN_NAME = /^[a-z0-9-]{1,32}$/
const chains = new Map<string, EscrowChainVerifier>()

/** Chains whose verifier ships inside the SDK: only their own module registers them, so nobody can register one first. */
const RESERVED = new Set(['bitcoin'])

function addChain(chain: string, verifier: EscrowChainVerifier): void {
  if (!CHAIN_NAME.test(chain)) throw new Error('escrow signing: bad chain name')
  if (chains.has(chain)) throw new Error(`escrow signing: chain ${chain} is already registered`)
  // The methods are taken now and called on the original `verifier`: a class instance keeps them on its prototype (a spread would lose them) and they may read `this`.
  const { checkPayload, payloadDigest, verifySigned } = verifier
  const frozen: EscrowChainVerifier = {
    networks: [...verifier.networks],
    payloadVersions: [...verifier.payloadVersions],
    checkPayload: (r) => checkPayload.call(verifier, r),
    payloadDigest: (r) => payloadDigest.call(verifier, r),
    verifySigned: (r, res) => verifySigned.call(verifier, r, res),
  }
  chains.set(chain, Object.freeze(frozen))
}

/** Adds a chain's verifier. Throws for a reserved chain name, or if the chain is already registered: a verifier is never replaced. */
export function registerEscrowChain(chain: string, verifier: EscrowChainVerifier): void {
  if (RESERVED.has(chain)) throw new Error(`escrow signing: chain ${chain} is reserved for the SDK's own module`)
  addChain(chain, verifier)
}

/** Internal (not in the SDK's public entry): the SDK's own chain modules register their reserved chain here, once. */
export function registerReservedEscrowChain(chain: string, verifier: EscrowChainVerifier): void {
  if (!RESERVED.has(chain)) throw new Error('escrow signing: not a reserved chain')
  addChain(chain, verifier)
}

const fail = (reason: string): ExternalSigningCheck => ({ ok: false, reason })
const isText = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max

/** Envelope checks, then the chain's own payload checks. Never throws. */
export function checkEscrowSigningRequest(request: EscrowSigningRequest, now: number = Date.now()): ExternalSigningCheck {
  try {
    if (!request || request.envelope !== 1) return fail('unknown envelope version')
    const v = chains.get(String(request.chain))
    if (!v) return fail('unknown chain')
    if (!v.networks.includes(request.network)) return fail('unknown network for this chain')
    if (!(ESCROW_OPERATIONS as readonly string[]).includes(request.operation)) return fail('unknown operation')
    if (!v.payloadVersions.includes(request.payloadVersion)) return fail('unknown payload version')
    if (!isText(request.escrowId, 128) || !isText(request.roundId, 128)) return fail('missing escrow or round')
    if (request.returnTo !== undefined && !isText(request.returnTo, 2048)) return fail('bad return destination')
    const expires = Date.parse(request.expiresAt)
    if (!isText(request.expiresAt, 64) || Number.isNaN(expires)) return fail('bad expiry')
    if (expires <= now) return fail('the request has expired')
    return v.checkPayload(request)
  } catch {
    return fail('malformed request')
  }
}

/** Hex SHA-256 binding a response to one request: every envelope field and the chain's payload digest. */
export function escrowSigningRequestDigest(request: EscrowSigningRequest): string {
  const v = chains.get(String(request.chain))
  if (!v) throw new Error('escrow signing: unknown chain')
  const canonical = JSON.stringify([request.envelope, request.chain, request.network, request.escrowId, request.roundId, request.operation, request.payloadVersion, v.payloadDigest(request), request.returnTo ?? null, request.expiresAt])
  return bytesToHex(sha256(new TextEncoder().encode(canonical)))
}

/** The Market's check of a response: a valid request, the same digest, a signed status, then the chain's own check. */
export function verifyEscrowSigningResponse(request: EscrowSigningRequest, response: EscrowSigningResponse, now: number = Date.now()): ExternalSigningCheck {
  const req = checkEscrowSigningRequest(request, now)
  if (!req.ok) return req
  try {
    if (!response || response.envelope !== 1) return fail('unknown envelope version')
    if (response.escrowId !== request.escrowId) return fail('response is for another escrow')
    if (response.requestDigest !== escrowSigningRequestDigest(request)) return fail('response answers a different request')
    if (response.status === 'cancelled') return fail('the request was cancelled; nothing was signed')
    if (response.status !== 'signed') return fail('unknown response status')
    return chains.get(request.chain)!.verifySigned(request, response)
  } catch {
    return fail('malformed response')
  }
}

/** What the Market page expects back: its own origin and trade path, and the escrow, round and operation it asked for. */
export interface EscrowSigningReturnExpectation {
  origin: string
  path: string
  escrowId: string
  roundId: string
  operation: EscrowOperation
}

/**
 * The Market's check of a response arriving back on its page: the request's return destination is exactly its own
 * origin and trade path (anything else is dropped, never followed), the request is for the escrow, round and operation
 * the page is waiting for, and the response answers that request (verifyEscrowSigningResponse). A response to another
 * operation, round or escrow never counts. Never throws.
 */
export function checkEscrowSigningReturn(request: EscrowSigningRequest, response: EscrowSigningResponse, expected: EscrowSigningReturnExpectation, now: number = Date.now()): ExternalSigningCheck {
  try {
    if (request?.returnTo === undefined) return fail('the request has no return destination')
    const url = new URL(request.returnTo)
    if (url.origin !== expected.origin || url.pathname !== expected.path) return fail('the return destination is not this trade')
    if (request.escrowId !== expected.escrowId) return fail('the request is for another escrow')
    if (request.roundId !== expected.roundId) return fail('the request is for another round')
    if (request.operation !== expected.operation) return fail('the request is for another operation')
    return verifyEscrowSigningResponse(request, response, now)
  } catch {
    return fail('bad return destination')
  }
}

/** The cancellation a signer returns: no signature, never closes a round. */
export function cancelEscrowSigningRequest(request: EscrowSigningRequest): EscrowSigningResponse {
  return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'cancelled' }
}
