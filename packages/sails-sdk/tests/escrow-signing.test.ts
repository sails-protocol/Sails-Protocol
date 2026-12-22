import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  cancelEscrowSigningRequest, checkEscrowSigningRequest, escrowSigningRequestDigest, registerEscrowChain, registerReservedEscrowChain,
  verifyEscrowSigningResponse, checkEscrowSigningReturn, ESCROW_OPERATIONS, ESCROW_SPEND_OPERATIONS, ESCROW_SETUP_OPERATIONS, ESCROW_PROOF_OPERATIONS, type EscrowSigningRequest, type EscrowSigningReturnExpectation,
} from '../src/modules/escrow-signing'
import { escrowSigningFragment, readEscrowSigningFragment, EscrowSigningRounds } from '../src/modules/escrow-signing-transport'

const SRC = path.join(__dirname, '../src')

// The module graph by source: every import/export-from/require, followed through relative files; packages are leaves.
function graph(entry: string): { files: Set<string>; packagesOf: Map<string, Set<string>> } {
  const files = new Set<string>()
  const packagesOf = new Map<string, Set<string>>()
  const walk = (file: string) => {
    if (files.has(file)) return
    files.add(file)
    const text = fs.readFileSync(file, 'utf8')
    const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4])
    const pkgs = new Set<string>()
    for (const spec of specs) {
      if (!spec.startsWith('.')) { pkgs.add(spec); continue }
      const base = path.resolve(path.dirname(file), spec.replace(/\.js$/, ''))
      const found = [base + '.ts', base + '.tsx', path.join(base, 'index.ts')].find((f) => fs.existsSync(f))
      if (!found) throw new Error(`unresolved import ${spec} in ${file}`)
      walk(found)
    }
    packagesOf.set(file, pkgs)
  }
  walk(entry)
  return { files, packagesOf }
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/')
const CHAIN_FORMAT_PACKAGES = /^(bitcoinjs-lib|@bitcoinerlab\/secp256k1|tiny-secp256k1|ecpair|bip174|@scure\/btc-signer)$/
// What the neutral module must never reach, directly or through any helper.
function neutralViolations(entry: string): string[] {
  const { files, packagesOf } = graph(entry)
  const out: string[] = []
  for (const f of files) for (const p of packagesOf.get(f)!) if (CHAIN_FORMAT_PACKAGES.test(p)) out.push(`package ${p} via ${path.basename(f)}`)
  return out
}

describe("escrow signing envelope: the neutral module knows no chain format", () => {
  it("its whole import graph is itself and the hex helper, and reaches no chain-format package", () => {
    const entry = path.join(SRC, 'modules/escrow-signing.ts')
    expect(neutralViolations(entry)).toEqual([])
    expect([...graph(entry).files].map(rel).sort()).toEqual(['encoding.ts', 'modules/escrow-signing.ts'])
  })


  it("the guard catches a Bitcoin package planted behind a helper (transitive, not only direct imports)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neutral-guard-'))
    try {
      fs.writeFileSync(path.join(dir, 'neutral.ts'), "import { help } from './helper'\nexport const x = help\n")
      fs.writeFileSync(path.join(dir, 'helper.ts'), "import { sub } from './deeper/sub'\nexport const help = sub\n")
      fs.mkdirSync(path.join(dir, 'deeper'))
      fs.writeFileSync(path.join(dir, 'deeper/sub.ts'), "import * as bitcoin from 'bitcoinjs-lib'\nexport const sub = bitcoin\n")
      expect(neutralViolations(path.join(dir, 'neutral.ts'))).toEqual(['package bitcoinjs-lib via sub.ts'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("the signing link format and the rounds are not in the SDK's public entry", async () => {
    const exported = Object.keys(await import('../src/index'))
    for (const name of ['escrowSigningFragment', 'readEscrowSigningFragment', 'EscrowSigningRounds', 'memoryRoundStore']) expect([name, exported.includes(name)]).toEqual([name, false])
    expect(Object.keys(await import('../src/modules/escrow-signing'))).not.toContain('escrowSigningFragment')
  })

  it("names exported from the envelope say nothing of a chain format", async () => {
    const exported = Object.keys(await import('../src/modules/escrow-signing'))
    expect(exported.filter((n) => /btc|bitcoin|psbt|taproot|tapleaf|script|asset/i.test(n))).toEqual([])
  })
})

describe("escrow signing envelope: a new chain plugs in without the Bitcoin module", () => {
  // A test chain: payload { text }, signed payload { text: 'signed:' + text }.
  registerEscrowChain('test', {
    networks: ['testnet-a'],
    payloadVersions: [1],
    checkPayload: (r) => (typeof (r.payload as { text?: unknown })?.text === 'string' ? { ok: true } : { ok: false, reason: 'bad test payload' }),
    payloadDigest: (r) => `digest:${(r.payload as { text: string }).text}`,
    verifySigned: (r, res) => ((res.payload as { text?: string })?.text === `signed:${(r.payload as { text: string }).text}` ? { ok: true } : { ok: false, reason: 'bad test signature' }),
  })
  const request: EscrowSigningRequest = {
    envelope: 1, chain: 'test', network: 'testnet-a', escrowId: 'esc-1', roundId: 'round-1', operation: 'RELEASE', payloadVersion: 1,
    payload: { text: 'hello' }, returnTo: 'https://market.example/trade', expiresAt: '2999-01-01T00:00:00Z',
  }
  const digest = escrowSigningRequestDigest(request)
  const signed = { envelope: 1 as const, escrowId: 'esc-1', requestDigest: digest, status: 'signed' as const, payload: { text: 'signed:hello' } }

  it("checks the envelope and passes a signed response through the chain's own verifier", () => {
    expect(checkEscrowSigningRequest(request)).toEqual({ ok: true })
    expect(verifyEscrowSigningResponse(request, signed)).toEqual({ ok: true })
    expect(verifyEscrowSigningResponse(request, { ...signed, payload: { text: 'signed:other' } })).toEqual({ ok: false, reason: 'bad test signature' })
  })

  it("fragment: a request and a response round-trip through #req= / #res=; anything else is null, never an error", () => {
    const withAccents = { ...request, payload: { text: 'negociação ✓' } }
    const frag = escrowSigningFragment('req', withAccents)
    expect(frag).toMatch(/^#req=[A-Za-z0-9_-]+$/)
    expect(readEscrowSigningFragment(frag, 'req')).toEqual(withAccents)
    expect(readEscrowSigningFragment(frag, 'res')).toBeNull()
    expect(readEscrowSigningFragment(escrowSigningFragment('res', signed), 'res')).toEqual(signed)
    // Near the 200 kB limit, encoded in chunks (no stack overflow), and past it refused.
    const big = { ...request, payload: { text: 'x'.repeat(140_000) } }
    const bigFrag = escrowSigningFragment('req', big)
    expect(bigFrag.length).toBeGreaterThan(180_000)
    expect(bigFrag.length).toBeLessThan(200_000)
    expect(readEscrowSigningFragment(bigFrag, 'req')).toEqual(big)
    expect(() => escrowSigningFragment('req', { ...request, payload: { text: 'x'.repeat(2_000_000) } })).not.toThrow()
    expect(readEscrowSigningFragment(escrowSigningFragment('req', { ...request, payload: { text: 'x'.repeat(160_000) } }), 'req')).toBeNull()
    for (const bad of ['', '#', '#req=', '#req=%%%', '#req=bm90IGpzb24', '#req=' + 'A'.repeat(200_001), '#other=abc']) expect(readEscrowSigningFragment(bad, 'req')).toBeNull()
  })

  it("rounds: only the open round's answer counts; once applied, the same answer changes nothing", () => {
    const rounds = new EscrowSigningRounds()
    expect(rounds.open(request)).toBe(digest)
    expect(rounds.current('esc-1')).toEqual(request)
    expect(rounds.receive('esc-2', signed)).toEqual({ status: 'refused', reason: 'response answers a different request' })
    expect(rounds.receive('esc-1', { ...signed, escrowId: 'esc-2' })).toEqual({ status: 'refused', reason: 'response is for another escrow' })
    expect(verifyEscrowSigningResponse(request, { ...signed, escrowId: 'esc-2' })).toEqual({ ok: false, reason: 'response is for another escrow' })
    expect(rounds.receive('esc-1', { ...signed, payload: { text: 'signed:other' } })).toEqual({ status: 'refused', reason: 'bad test signature' })
    expect(rounds.receive('esc-1', signed)).toEqual({ status: 'accepted', request })
    expect(rounds.current('esc-1')).toBeUndefined()
    expect(rounds.receive('esc-1', signed)).toEqual({ status: 'already-applied' })
    expect(rounds.receive('esc-1', { nope: 1 } as never)).toEqual({ status: 'refused', reason: 'malformed response' })
  })

  it("rounds: an answer to a replaced round is refused and never advances the new one", () => {
    const rounds = new EscrowSigningRounds()
    rounds.open(request)
    const next = { ...request, roundId: 'round-2' }
    rounds.open(next)
    expect(rounds.receive('esc-1', signed)).toEqual({ status: 'refused', reason: 'this answer is from an earlier round; nothing changed' })
    expect(rounds.current('esc-1')).toEqual(next)
    const nextSigned = { ...signed, requestDigest: escrowSigningRequestDigest(next) }
    expect(rounds.receive('esc-1', nextSigned)).toEqual({ status: 'accepted', request: next })
  })

  it("rounds: a cancellation, real or forged, never closes the round; the signed answer of that round is still accepted", () => {
    const rounds = new EscrowSigningRounds()
    rounds.open(request)
    expect(rounds.receive('esc-1', cancelEscrowSigningRequest(request))).toEqual({ status: 'cancelled' })
    const forged = { envelope: 1 as const, escrowId: 'esc-1', requestDigest: digest, status: 'cancelled' as const }
    expect(rounds.receive('esc-1', forged)).toEqual({ status: 'cancelled' })
    expect(rounds.current('esc-1')).toEqual(request)
    expect(rounds.receive('esc-1', signed)).toEqual({ status: 'accepted', request })
  })

  it("rounds: an expired round's answer is refused; a page reload rebuilds the open round from the store", () => {
    const now = Date.parse('2026-12-11T00:00:00Z')
    const kept = new Map<string, unknown>()
    const store = { get: (id: string) => kept.get(id) as never, set: (id: string, v: unknown) => { kept.set(id, JSON.parse(JSON.stringify(v))) } }
    const short = { ...request, expiresAt: '2026-12-11T00:10:00Z' }
    new EscrowSigningRounds(store).open(short, now)
    const reloaded = new EscrowSigningRounds(store)
    expect(reloaded.current('esc-1')).toEqual(short)
    const ans = { ...signed, requestDigest: escrowSigningRequestDigest(short) }
    expect(reloaded.receive('esc-1', ans, Date.parse('2026-12-11T00:11:00Z'))).toEqual({ status: 'refused', reason: 'the request has expired' })
    expect(reloaded.receive('esc-1', ans, Date.parse('2026-12-11T00:05:00Z'))).toEqual({ status: 'accepted', request: short })
    expect(() => reloaded.open({ ...request, chain: 'nochain' })).toThrow('unknown chain')
  })

  it("the three spend operations still work; the two proofs and the two setup records are separate kinds that move no funds", () => {
    expect([...ESCROW_SPEND_OPERATIONS]).toEqual(['RELEASE', 'REFUND', 'SPLIT'])
    expect([...ESCROW_PROOF_OPERATIONS]).toEqual(['KEY_POSSESSION', 'PAYOUT_DESTINATION'])
    expect([...ESCROW_SETUP_OPERATIONS]).toEqual(['POLICY_CONFIRMATION', 'DEPOSIT_RECORD'])
    expect([...ESCROW_OPERATIONS]).toEqual([...ESCROW_SPEND_OPERATIONS, ...ESCROW_PROOF_OPERATIONS, ...ESCROW_SETUP_OPERATIONS])
    for (const operation of ESCROW_OPERATIONS) {
      const r = { ...request, operation }
      expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
      expect(verifyEscrowSigningResponse(r, { ...signed, requestDigest: escrowSigningRequestDigest(r) })).toEqual({ ok: true })
    }
  })

  it("changing the operation invalidates the response: a possession answer is never a destination or a spend", () => {
    const asked = (operation: (typeof ESCROW_OPERATIONS)[number]) => ({ ...request, operation })
    const possessionAnswer = { ...signed, requestDigest: escrowSigningRequestDigest(asked('KEY_POSSESSION')) }
    for (const other of ['PAYOUT_DESTINATION', 'RELEASE', 'REFUND', 'SPLIT'] as const) {
      expect(verifyEscrowSigningResponse(asked(other), possessionAnswer)).toEqual({ ok: false, reason: 'response answers a different request' })
    }
    const destinationAnswer = { ...signed, requestDigest: escrowSigningRequestDigest(asked('PAYOUT_DESTINATION')) }
    for (const other of ['KEY_POSSESSION', 'RELEASE', 'REFUND', 'SPLIT'] as const) {
      expect(verifyEscrowSigningResponse(asked(other), destinationAnswer)).toEqual({ ok: false, reason: 'response answers a different request' })
    }
  })

  it("a return counts only on the same trade page, for the escrow, round and operation the page asked for", () => {
    const expected: EscrowSigningReturnExpectation = { origin: 'https://market.example', path: '/trade', escrowId: 'esc-1', roundId: 'round-1', operation: 'RELEASE' }
    expect(checkEscrowSigningReturn(request, signed, expected)).toEqual({ ok: true })
    const refused: [Partial<EscrowSigningRequest>, Partial<typeof expected>, string][] = [
      [{ returnTo: 'https://evil.example/trade' }, {}, 'the return destination is not this trade'],
      [{ returnTo: 'https://market.example.evil.example/trade' }, {}, 'the return destination is not this trade'],
      [{ returnTo: 'https://market.example/other-trade' }, {}, 'the return destination is not this trade'],
      [{ returnTo: 'javascript:alert(1)' }, {}, 'the return destination is not this trade'],
      [{ returnTo: undefined }, {}, 'the request has no return destination'],
      [{ returnTo: 'not a url' }, {}, 'bad return destination'],
      [{}, { escrowId: 'esc-2' }, 'the request is for another escrow'],
      [{}, { roundId: 'round-2' }, 'the request is for another round'],
      [{}, { operation: 'KEY_POSSESSION' }, 'the request is for another operation'],
    ]
    for (const [req, exp, reason] of refused) {
      const r = { ...request, ...req }
      expect(checkEscrowSigningReturn(r, { ...signed, requestDigest: escrowSigningRequestDigest(r) }, { ...expected, ...exp })).toEqual({ ok: false, reason })
    }
    // The right page, but an answer to another request.
    expect(checkEscrowSigningReturn(request, { ...signed, requestDigest: escrowSigningRequestDigest({ ...request, operation: 'REFUND' }) }, expected)).toEqual({ ok: false, reason: 'response answers a different request' })
  })

  it("binds the digest to every envelope field and the payload", () => {
    const changes: Partial<EscrowSigningRequest>[] = [
      { network: 'x' }, { escrowId: 'esc-2' }, { roundId: 'round-2' }, { operation: 'REFUND' }, { payloadVersion: 2 },
      { payload: { text: 'bye' } }, { returnTo: 'https://other.example/' }, { returnTo: undefined }, { expiresAt: '2998-01-01T00:00:00Z' },
    ]
    for (const c of changes) expect(escrowSigningRequestDigest({ ...request, ...c })).not.toBe(digest)
    // A response from another escrow or round never answers this request.
    expect(verifyEscrowSigningResponse(request, { ...signed, requestDigest: escrowSigningRequestDigest({ ...request, roundId: 'round-0' }) })).toEqual({ ok: false, reason: 'response answers a different request' })
    expect(verifyEscrowSigningResponse(request, { ...signed, requestDigest: escrowSigningRequestDigest({ ...request, escrowId: 'esc-9' }) })).toEqual({ ok: false, reason: 'response answers a different request' })
  })

  it("refuses unknown envelope, chain, network, operation, payload version, an expired request and a malformed one", () => {
    const now = Date.parse('2026-12-11T00:00:00Z')
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ envelope: 2 }, 'unknown envelope version'],
      [{ chain: 'nochain' }, 'unknown chain'],
      [{ network: 'mainnet' }, 'unknown network for this chain'],
      [{ operation: 'STEAL' }, 'unknown operation'],
      [{ payloadVersion: 9 }, 'unknown payload version'],
      [{ roundId: '' }, 'missing escrow or round'],
      [{ expiresAt: 'soon' }, 'bad expiry'],
      [{ expiresAt: '2026-12-10T00:00:00Z' }, 'the request has expired'],
      [{ payload: { nope: 1 } }, 'bad test payload'],
    ]
    for (const [c, reason] of cases) expect(checkEscrowSigningRequest({ ...request, ...c } as EscrowSigningRequest, now)).toEqual({ ok: false, reason })
    expect(checkEscrowSigningRequest(null as unknown as EscrowSigningRequest)).toEqual({ ok: false, reason: 'unknown envelope version' })
    expect(verifyEscrowSigningResponse({ ...request, chain: 'nochain' }, signed)).toEqual({ ok: false, reason: 'unknown chain' })
  })

  it("a cancellation carries no signature and is never accepted as one", () => {
    const cancelled = cancelEscrowSigningRequest(request)
    expect(cancelled).toEqual({ envelope: 1, escrowId: 'esc-1', requestDigest: digest, status: 'cancelled' })
    expect(verifyEscrowSigningResponse(request, cancelled)).toEqual({ ok: false, reason: 'the request was cancelled; nothing was signed' })
    expect(verifyEscrowSigningResponse(request, { ...cancelled, payload: { text: 'signed:hello' } })).toEqual({ ok: false, reason: 'the request was cancelled; nothing was signed' })
    expect(verifyEscrowSigningResponse(request, { ...signed, status: 'maybe' as never })).toEqual({ ok: false, reason: 'unknown response status' })
  })

  it("the public register refuses the reserved 'bitcoin' chain even before the Bitcoin module is loaded", () => {
    expect(checkEscrowSigningRequest({ ...request, chain: 'bitcoin', network: 'regtest' })).toEqual({ ok: false, reason: 'unknown chain' })
    const acceptAll = { networks: ['regtest'], payloadVersions: [1], checkPayload: () => ({ ok: true }), payloadDigest: () => '', verifySigned: () => ({ ok: true }) }
    expect(() => registerEscrowChain('bitcoin', acceptAll)).toThrow('chain bitcoin is reserved')
    expect(checkEscrowSigningRequest({ ...request, chain: 'bitcoin', network: 'regtest' })).toEqual({ ok: false, reason: 'unknown chain' })
    expect(() => registerReservedEscrowChain('test2', acceptAll)).toThrow('not a reserved chain')
  })

  it("the reserved registrar is not in the SDK's public entry", () => {
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    expect(index).not.toMatch(/registerReservedEscrowChain/)
  })

  it("registration only adds: a registered chain is never replaced", async () => {
    expect(() => registerEscrowChain('test', { networks: [], payloadVersions: [], checkPayload: () => ({ ok: true }), payloadDigest: () => '', verifySigned: () => ({ ok: true }) })).toThrow('already registered')
    expect(() => registerEscrowChain('Bad Name', { networks: [], payloadVersions: [], checkPayload: () => ({ ok: true }), payloadDigest: () => '', verifySigned: () => ({ ok: true }) })).toThrow('bad chain name')
  })
})

describe("escrow signing envelope: a chain registered as a class instance keeps its methods and its receiver", () => {
  // The methods live on the prototype and read `this`: a copy of the instance's own fields alone would lose them.
  class ClassChain {
    networks = ['class-net']
    payloadVersions = [1]
    constructor(private readonly prefix: string) {}
    checkPayload(r: EscrowSigningRequest) { return typeof (r.payload as { text?: unknown })?.text === 'string' ? { ok: true } : { ok: false, reason: `${this.prefix}: bad payload` } }
    payloadDigest(r: EscrowSigningRequest) { return `${this.prefix}:${(r.payload as { text: string }).text}` }
    verifySigned(r: EscrowSigningRequest, res: { payload?: unknown }) { return (res.payload as { text?: string })?.text === `${this.prefix}-signed` ? { ok: true } : { ok: false, reason: `${this.prefix}: bad signature` } }
  }
  const chain = new ClassChain('cls')
  registerEscrowChain('class-chain', chain)
  const request: EscrowSigningRequest = {
    envelope: 1, chain: 'class-chain', network: 'class-net', escrowId: 'esc-1', roundId: 'round-1', operation: 'RELEASE', payloadVersion: 1,
    payload: { text: 'hello' }, expiresAt: '2999-01-01T00:00:00Z',
  }

  it("uses checkPayload, payloadDigest and verifySigned of the instance, each with the instance as `this`", () => {
    expect(checkEscrowSigningRequest(request)).toEqual({ ok: true })
    expect(checkEscrowSigningRequest({ ...request, payload: {} })).toEqual({ ok: false, reason: 'cls: bad payload' })
    const digest = escrowSigningRequestDigest(request)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    const signed = { envelope: 1 as const, escrowId: 'esc-1', requestDigest: digest, status: 'signed' as const, payload: { text: 'cls-signed' } }
    expect(verifyEscrowSigningResponse(request, signed)).toEqual({ ok: true })
    expect(verifyEscrowSigningResponse(request, { ...signed, payload: { text: 'other' } })).toEqual({ ok: false, reason: 'cls: bad signature' })
  })

  it("a method replaced on the instance after registration changes nothing (the registered verifier is fixed)", () => {
    const before = escrowSigningRequestDigest(request)
    chain.payloadDigest = () => 'tampered'
    chain.networks.push('later-net')
    expect(escrowSigningRequestDigest(request)).toBe(before)
    expect(checkEscrowSigningRequest({ ...request, network: 'later-net' })).toEqual({ ok: false, reason: 'unknown network for this chain' })
  })
})
