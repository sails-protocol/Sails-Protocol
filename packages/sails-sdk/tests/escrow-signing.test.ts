import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  cancelEscrowSigningRequest, checkEscrowSigningRequest, escrowSigningRequestDigest, registerEscrowChain, registerReservedEscrowChain,
  verifyEscrowSigningResponse, type EscrowSigningRequest,
} from '../src/modules/escrow-signing'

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
