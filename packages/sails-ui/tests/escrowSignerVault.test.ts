import { readFileSync } from 'fs'
import { join } from 'path'
import { buildGen2Policy, gen2EscrowFromPolicy } from '../../sails-sdk/src/modules/gen2-escrow'
import { Gen2Signer } from '../../sails-sdk/src/modules/gen2-signer'
import {
  encryptedRegistry, entropyFromPhrase, fingerprintOf, loadSealed, open, phraseCheckPasses, phraseCheckPositions, phraseOf, seal, seedOf, storeSealed,
  type KeyValue,
} from '../src/escrow-signer/vault'
import { armAfterDelay, buildNetwork, CONFIRM_DELAY_MS, idbStore, requestMatchesBuild } from '../src/escrow-signer/app'
import { ESCROW_SIGNER_ENVIRONMENTS, escrowSignerEnvironment } from '../src/escrow-signer/environments'
import { refusal } from '../src/escrow-signer/reasons'
import { T } from '../src/escrow-signer/texts'

const kv = (): KeyValue & { raw: Map<string, string> } => {
  const raw = new Map<string, string>()
  return {
    raw, get: async (k) => raw.get(k), put: async (k, v) => { raw.set(k, v) }, keys: async (p) => [...raw.keys()].filter((k) => k.startsWith(p)),
    putIf: async (k, expected, v) => { if (raw.get(k) !== expected) return false; raw.set(k, v); return true },
  }
}
// Test entropy only.
const ENTROPY = new Uint8Array(32).fill(7)

describe("escrow signer: 24-word phrase", () => {
  it("phrase round trip; wrong checksum, wrong count and the check of three words", () => {
    const words = phraseOf(ENTROPY)
    expect(words).toHaveLength(24)
    expect(entropyFromPhrase(`  ${words.join('  ').toUpperCase()} `)).toEqual(ENTROPY)
    expect(entropyFromPhrase(words.slice(0, 23).join(' '))).toBeNull()
    expect(entropyFromPhrase([...words.slice(0, 23), words[0] === 'abandon' ? 'ability' : 'abandon'].join(' '))).toBeNull()
    const seq = [20, 3, 3, 10]
    expect(phraseCheckPositions(() => seq.shift()!)).toEqual([3, 10, 20])
    const right = Object.fromEntries([2, 11, 19].map((p) => [p, words[p]!]))
    expect(phraseCheckPasses(ENTROPY, right)).toBe(true)
    expect(phraseCheckPasses(ENTROPY, { ...right, 11: 'zoo' })).toBe(false)
    expect(phraseCheckPasses(ENTROPY, { 2: words[2]! })).toBe(false)
  })

  it("the phrase is standard BIP-39 (fixed vector: all-zero entropy) and gives a 64-byte seed", () => {
    const zero = new Uint8Array(32)
    expect(phraseOf(zero).join(' ')).toBe('abandon '.repeat(23) + 'art')
    expect(seedOf(zero)).toHaveLength(64)
  })
})

describe("escrow signer: encrypted backup file and storage", () => {
  it("seals and opens; wrong password, tampering, weak or huge iterations refused; never replaces another signer", async () => {
    const s = await seal(ENTROPY, 'correct horse battery')
    expect(s.fingerprint).toBe(fingerprintOf(ENTROPY))
    await expect(open(s, 'correct horse battery')).resolves.toEqual(ENTROPY)
    await expect(open(s, 'wrong password!')).rejects.toThrow('wrong password')
    await expect(open({ ...s, ciphertext: (s.ciphertext[0] === '0' ? '1' : '0') + s.ciphertext.slice(1) }, 'correct horse battery')).rejects.toThrow('wrong password')
    await expect(open({ ...s, kdf: { ...s.kdf, iterations: 1000 } }, 'correct horse battery')).rejects.toThrow('too weak')
    await expect(open({ ...s, kdf: { ...s.kdf, iterations: 2 ** 31 } }, 'correct horse battery')).rejects.toThrow('out of range')
    await expect(seal(ENTROPY, 'short')).rejects.toThrow('too short')
    const store = kv()
    await storeSealed(store, s)
    await expect(loadSealed(store)).resolves.toEqual(s)
    await expect(storeSealed(store, await seal(new Uint8Array(32).fill(8), 'correct horse battery'))).rejects.toThrow('another signer')
  }, 60_000)

  it("registered escrows are stored encrypted, read back, and keep the recovery-file mark across updates", async () => {
    const store = kv()
    const reg = await encryptedRegistry(store, ENTROPY)
    const signers = [0, 1, 2, 3, 4].map((i) => new Gen2Signer(new Uint8Array(32).fill(i + 1), { get: async () => undefined, update: async (_id, f) => f(undefined), list: async () => [] }, { maxFeeRateSatPerVb: 10 }))
    const roles = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
    const x = await Promise.all(signers.map((s, i) => s.accountXpub('esc_v', 'regtest', roles[i])))
    const policy = buildGen2Policy({ buyer: x[0], seller: x[1], arbiters: [x[2], x[3], x[4]] }, 'regtest')
    const own = new Gen2Signer(new Uint8Array(32).fill(1), reg, { maxFeeRateSatPerVb: 10 })
    await own.register('esc_v', 'regtest', 'BUYER', policy)
    expect([...store.raw.values()].join()).not.toContain(x[0])
    await reg.markSaved('esc_v', 'agora')
    await reg.update('esc_v', (r) => ({ ...r!, funded: { txid: 'ab'.repeat(32), vout: 0, amountSats: '1000' } }))
    expect(await reg.records()).toEqual([expect.objectContaining({ recoverySavedAt: 'agora', registration: expect.objectContaining({ address: gen2EscrowFromPolicy(policy, 'regtest').address }) })])
    await reg.markSaved('esc_v', 'depois', true) // restored from a file the person holds: not shown as downloaded
    expect(await reg.records()).toEqual([expect.objectContaining({ recoverySavedAt: 'depois', recoveryRestored: true })])
    await reg.update('esc_v', (r) => r!) // an update (deposit, operator decision) keeps both marks
    expect(await reg.records()).toEqual([expect.objectContaining({ recoverySavedAt: 'depois', recoveryRestored: true })])
    const otherKey = await encryptedRegistry(store, new Uint8Array(32).fill(9))
    await expect(otherKey.get('esc_v')).rejects.toThrow()
  })
})

describe("escrow signer page", () => {
  it("confirm button stays disabled for the delay after it appears", () => {
    const b = { disabled: false }
    let run: (() => void) | undefined
    armAfterDelay(b, (f, ms) => { expect(ms).toBe(CONFIRM_DELAY_MS); run = f })
    expect(b.disabled).toBe(true)
    run!()
    expect(b.disabled).toBe(false)
  })

  it("renders with textContent only, imports nothing from the Market, and talks to no network", () => {
    const dir = join(__dirname, '../src/escrow-signer')
    const files = ['app.ts', 'vault.ts', 'texts.ts', 'main.ts', 'fragment.ts', 'return.ts', 'reasons.ts']
    const read = (f: string) => readFileSync(join(dir, f), 'utf8')
    const src = files.map(read).join('\n')
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/)
    expect(src).not.toMatch(/fetch\(|XMLHttpRequest|WebSocket|postMessage|sendBeacon|location\.search|location\.assign|location\.href\s*=|window\.open|navigator\.serviceWorker/)
    // Only the fragment module reads location.hash (and clears it); only the return module navigates, after the list check.
    for (const f of files) if (f !== 'fragment.ts') expect(read(f)).not.toMatch(/location\.hash/)
    expect(read('fragment.ts').match(/location\.\w+/g)).toEqual(['location.hash', 'location.pathname'])
    expect(src.match(/location\.replace\(/g)).toHaveLength(1)
    expect(read('return.ts')).toMatch(/const to = allowedReturn\(url\)\n  if \(!to\) return false\n  location\.replace\(to \+ /)
    expect(read('main.ts').split('\n').find((l) => l.startsWith('import'))).toBe("import { initialHash } from './fragment'")
    expect(src).not.toMatch(/from '\.\.\/(components|pages|lib|context|hooks|i18n|signer)\//)
    const html = readFileSync(join(__dirname, '../escrow-signer.html'), 'utf8')
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain("script-src 'self'")
  })
})

describe("escrow signer refusals", () => {
  it("every fixed refusal the SDK or the vault can raise on this page is shown in Portuguese with what to do", () => {
    const files = ['gen2-escrow.ts', 'gen2-spend.ts', 'gen2-signer.ts', 'escrow-signing.ts', 'gen2-escrow-verifier.ts'].map((f) => join(__dirname, '../../sails-sdk/src/modules', f)).concat(join(__dirname, '../src/escrow-signer/vault.ts'))
    const msgs = new Set<string>()
    const templates = new Set<string>()
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/(?:Error\(|reason: )'([^']+)'/g)) msgs.add(m[1]!)
      for (const m of src.matchAll(/(?:Error\(|reason: )"([^"]+)"/g)) msgs.add(m[1]!)
      for (const m of src.matchAll(/(?:Error\(|reason: )`([^`]+)`/g)) (m[1]!.includes('${') ? templates.add(m[1]!) : msgs.add(m[1]!))
    }
    // A refusal built from a template: a concrete instance this page can show must be translated. A template that only
    // forwards another refusal behind a prefix is covered by that refusal; the others not reachable here are listed.
    const forwards = /^(gen2 [a-z ]+: )?\$\{[^}]+\}$/
    const SAMPLES: Record<string, string> = {
      '${f} does not follow from the keys': 'a leaf does not follow from the keys',
      'gen2 spend: bad origin for ${role}': 'gen2 spend: bad origin for BUYER',
      'gen2 spend: miner fee ${fee} is above the cap of ${req.maxFeeRateSatPerVb} sat/vB': 'gen2 spend: miner fee 3000 is above the cap of 1 sat/vB',
      'gen2 spend: miner fee ${fee} is above the cap of ${GEN2_MAX_FEE_RATE_SAT_PER_VB} sat/vB': 'gen2 spend: miner fee 3000 is above the cap of 25 sat/vB',
      'the file is for ${c.network}, not ${netOf(env.network)}': 'the file is for regtest, not testnet',
      'a ${request.operation} does not leave by the ${String(p.path)} way out': 'a RELEASE does not leave by the SELLER_WITH_QUORUM way out',
      'a ${request.operation} pays the ${payee.toLowerCase()}, not the ${String(p.payee?.role).toLowerCase()}': 'a RELEASE pays the buyer, not the seller',
      'the payout address was not authorized by the ${payee.toLowerCase()} for this deposit': 'the payout address was not authorized by the seller for this deposit',
      "the spend pays someone other than the ${payee.toLowerCase()}'s authorized address": "the spend pays someone other than the buyer's authorized address",
    }
    // Not reachable from this page: descriptor parsing, chain registration, and the node's own proportional fee guard.
    const templateUnreachable = /^descriptor: |^escrow signing: chain |is above \$\{.*(%|bps) of the escrow/
    const instances = [...templates].filter((t) => !forwards.test(t) && !templateUnreachable.test(t))
    expect(instances.filter((t) => !SAMPLES[t])).toEqual([])
    expect(instances.filter((t) => refusal(new Error(SAMPLES[t]!)).includes('detalhe técnico'))).toEqual([])
    expect(instances.length).toBeGreaterThanOrEqual(8)
    // Not reachable from this page: the node's fee-floor helper (gen2 floor: argument checks), key possession proofs, descriptor checksums, leaf length guards, chain registration,
    // and the Market's own checks of a signed response (this page answers requests, it never verifies answers).
    const reachable = [...msgs].filter((m) => !/^gen2 (possession|leaf|proof|destination|floor):|^the payee has not signed its payout address$|^the bitcoin escrow spends by RELEASE or REFUND only$|^only a party authorizes a payout destination$|^not a proof operation$|^the proof |^the round is not this proof|^gen2 spend: the fee share cap|^descriptor|^escrow signing:|^leaf script too large$|^unsigned transaction changed$|^no new signature$|^malformed response$|^response answers a different request$|^response is for another escrow$|^this answer is from an earlier round; nothing changed$/.test(m))
    expect(reachable.length).toBeGreaterThan(50)
    // The capture stops at an escaped quote (escrow\\'s): look those up by their full text.
    const full = (m: string) => (m.endsWith('\\') ? m.slice(0, -1) + "'s funded output" : m)
    const untranslated = reachable.filter((m) => refusal(new Error(full(m))).includes('detalhe técnico'))
    expect(untranslated).toEqual([])
  })

  it("variable refusals and unknown ones still say what to do", () => {
    expect(refusal(new Error('gen2 spend: miner fee 3000 is above the cap of 1 sat/vB'))).toBe('Recusado. A taxa de mineração (3000 sats) passa do teto deste assinador (1 sat/vB). Diminua a taxa, ou suba o teto na tela principal se você concordar.')
    expect(refusal('the file is for regtest, not testnet')).toContain('rede regtest')
    expect(refusal(new Error('bcrt1qxyz has no matching Script'))).toContain('endereço de destino')
    expect(refusal(new Error('something new'))).toMatch(/^Recusado por uma verificação de segurança\. .*não assine/)
  })
})

describe("escrow signer automatic return", () => {
  it("returns only to a listed exact origin and path; https only, http://localhost only in the local build", () => {
    const { allowedReturn } = require('../src/escrow-signer/return') as typeof import('../src/escrow-signer/return')
    const list = ['https://market.example/trade', 'http://localhost:5240/trade']
    expect(allowedReturn('https://market.example/trade?escrow=e1&x=<script>', list, false)).toBe('https://market.example/trade')
    expect(allowedReturn('http://localhost:5240/trade?escrow=e1', list, true)).toBe('http://localhost:5240/trade')
    for (const bad of [
      'http://localhost:5240/trade', // not the local build below
    ]) expect(allowedReturn(bad, list, false)).toBeNull()
    for (const bad of [
      'https://market.example/trade/', 'https://market.example/trade2', 'https://market.example.evil/trade', 'https://evil.example/https://market.example/trade',
      'https://user@market.example/trade', 'https://market.example/trade#res=x', 'http://market.example/trade', 'https://market.example:444/trade',
      'javascript:alert(1)', 'not a url', 42, undefined, 'https://market.example/' + 'a'.repeat(3000),
    ]) expect(allowedReturn(bad, list, true)).toBeNull()
  })
})

describe("escrow signer builds per environment", () => {
  it("an absent or unknown environment fails the build; the local build fixes regtest and returns only to the local Market", () => {
    for (const name of [undefined, '', 'prod', 'Local', 'toString', '__proto__']) expect(() => escrowSignerEnvironment(name)).toThrow(/unknown build environment/)
    expect(escrowSignerEnvironment('local')).toEqual({ name: 'local', network: 'regtest', returnTo: ['http://localhost:5240/trade', 'http://127.0.0.1:5240/trade'], localhost: true })
    expect(Object.keys(ESCROW_SIGNER_ENVIRONMENTS)).toEqual(['local', 'local-signet'])
    expect(escrowSignerEnvironment('local-signet')).toMatchObject({ network: 'signet', localhost: true })
    expect(T.testNetwork('signet')).toContain('(signet)')
  })

  it("refuses an unlisted network, localhost outside the local build, plain http, and a return address that is not an exact origin and path", () => {
    const one = (env: object, name = 'staging') => () => escrowSignerEnvironment(name, { [name]: { network: 'regtest', returnTo: [], localhost: false, ...env } as never })
    expect(one({ network: 'testnet' })).toThrow(/not listed/)
    expect(one({ network: 'mainnet' })).toThrow(/not listed/)
    expect(one({ localhost: true, returnTo: ['http://localhost:5240/trade'] })).toThrow(/only a local build/)
    expect(one({ returnTo: ['http://localhost:5240/trade'] })).toThrow(/not https/)
    expect(one({ returnTo: ['http://market.example/trade'] })).toThrow(/not https/)
    for (const bad of ['https://market.example/trade?x=1', 'https://market.example/trade#a', 'https://u@market.example/trade', 'https://market.example', 'not a url']) expect(one({ returnTo: [bad] })).toThrow(/exact origin and path|bad return address/)
    expect(one({ returnTo: ['https://market.example/trade'] })()).toMatchObject({ name: 'staging', network: 'regtest' })
  })

  it("the page starts only with a listed network fixed by its build", () => {
    expect(buildNetwork('regtest')).toBe('regtest')
    expect(buildNetwork('signet')).toBe('signet')
    for (const n of [undefined, '', 'testnet', 'mainnet', 'Regtest', 1]) expect(() => buildNetwork(n)).toThrow(/names no listed network/)
    // A request is answered only for the build's own network: testnet never stands in for signet, nor regtest for it.
    expect(requestMatchesBuild({ network: 'signet' }, 'signet')).toBe(true)
    for (const [req, net] of [[{ network: 'testnet' }, 'signet'], [{ network: 'regtest' }, 'signet'], [{ network: 'signet' }, 'regtest'], [{}, 'regtest'], [null, 'regtest']] as const) {
      expect(requestMatchesBuild(req, net)).toBe(false)
    }
  })
})

describe("escrow signer: what a link from the Market can reach", () => {
  it("a request in the link only fills the release review: it never opens the manual ways out", () => {
    const app = readFileSync(join(__dirname, '../src/escrow-signer/app.ts'), 'utf8')
    const pendingBranch = app.slice(app.indexOf('if (pending) {'), app.indexOf('} else void home()'))
    expect(pendingBranch).toContain('void requestFlow(req, err)')
    expect(pendingBranch).not.toMatch(/signFlow|newExit|join\(|recordDeposit|restoreEscrow|signReceived|combine/)
    const flow = app.slice(app.indexOf('const requestFlow = async'), app.indexOf('const signReceived = ()'))
    expect(flow).toContain('signer.reviewRequest(req)')
    expect(flow).toContain('signer.signRequest(req)')
    expect(flow).not.toMatch(/signer\.(review|sign)\(|signFlow/)
  })
  it("a setup request is reviewed here before the confirmation, and the recovery file has its screen before any return", () => {
    const app = readFileSync(join(__dirname, '../src/escrow-signer/app.ts'), 'utf8')
    const flow = app.slice(app.indexOf('const setupFlow = async'), app.indexOf('const requestFlow = async'))
    const at = (s: string) => { const i = flow.indexOf(s); expect([s, i >= 0]).toEqual([s, true]); return i }
    // Each kind is checked by the signer (own keys, the policy, the deposit's exact output) before the confirm button.
    for (const r of ['signer.reviewKeyRound(', 'signer.reviewPolicyConfirmation(', 'signer.reviewDepositRecord(']) expect(at(r)).toBeLessThan(at('armAfterDelay(ok)'))
    expect(at('armAfterDelay(ok)')).toBeLessThan(at('signer.signKeyRound('))
    // The deposit's recovery file: its own screen comes before the answer can go back, and that return waits for a click there.
    expect(at('if (recovery !== undefined) { keepRecovery(req.escrowId, recovery, () => { if (!returnToMarket(req.returnTo, answer)) answerFile() }, back); return }')).toBeLessThan(at('if (returnToMarket(req.returnTo, answer)) return'))
    expect(flow.match(/returnToMarket\(/g)).toHaveLength(3) // the cancellation, a setup answer, and the deposit's click
    // Kept is what the person says, never the download: one confirmation button marks it, and the restore from the file itself.
    expect(app.match(/markSaved\(/g)).toHaveLength(2)
    expect(app).toMatch(/const kept = button\(T\.recoveryKept, async \(\) => \{\n\s+kept\.disabled = true\n\s+try \{ await registry\.markSaved\(escrowId, nowText\(\)\) \}/)
    expect(app).toMatch(/registry\.markSaved\(r\.escrowId, nowText\(\), true\)/)
    expect(flow).not.toMatch(/signFlow|newExit|restoreEscrow|signReceived|combine\(/)
    // The request flow sends only setup kinds there; a version-2 key registration stays on the proof flow.
    expect(app).toContain("(req?.operation === 'KEY_POSSESSION' && req?.payloadVersion === 3) || req?.operation === 'POLICY_CONFIRMATION' || req?.operation === 'DEPOSIT_RECORD'")
  })
})

describe("escrow signer storage: one operator decision per output across tabs, reloads and a new fee cap", () => {
  const roles = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
  const funded = { txid: 'ab'.repeat(32), vout: 1, amountSats: 100_000n }
  const decision = (path: 'SELLER_WITH_QUORUM' | 'BUYER_WITH_QUORUM') => ({ escrowId: 'esc_v', path, funded, outputs: [{ address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', valueSats: 99_000n }] })
  // Test seeds only. The operator (ARBITER_1) is registered once on `store`; each "tab" opens its own registry over it.
  async function operatorStorage(store: KeyValue) {
    const signers = [0, 1, 2, 3, 4].map((i) => new Gen2Signer(new Uint8Array(32).fill(i + 1), { get: async () => undefined, update: async (_id, f) => f(undefined), list: async () => [] }, { maxFeeRateSatPerVb: 10 }))
    const x = await Promise.all(signers.map((s, i) => s.accountXpub('esc_v', 'regtest', roles[i])))
    const policy = buildGen2Policy({ buyer: x[0], seller: x[1], arbiters: [x[2], x[3], x[4]] }, 'regtest')
    const tab = async (cap = 10) => new Gen2Signer(new Uint8Array(32).fill(3), await encryptedRegistry(store, ENTROPY), { maxFeeRateSatPerVb: cap })
    await (await tab()).register('esc_v', 'regtest', 'ARBITER_1', policy)
    return tab
  }
  const statuses = (out: PromiseSettledResult<unknown>[]) => out.map((o) => o.status).sort()

  it("two tabs (two registries over the same storage) sign conflicting decisions at once: exactly one is signed", async () => {
    const tab = await operatorStorage(kv())
    const [a, b] = [await tab(), await tab()]
    expect(statuses(await Promise.allSettled([a.sign(decision('SELLER_WITH_QUORUM')), b.sign(decision('BUYER_WITH_QUORUM'))]))).toEqual(['fulfilled', 'rejected'])
  })

  it("the mutant storage (a put that ignores what is stored) lets both tabs sign: the guarantee is the compare-and-set", async () => {
    const store = kv()
    const blind: KeyValue = { ...store, putIf: async (k, _expected, v) => { await store.put(k, v); return true } }
    const tab = await operatorStorage(blind)
    const [a, b] = [await tab(), await tab()]
    expect(statuses(await Promise.allSettled([a.sign(decision('SELLER_WITH_QUORUM')), b.sign(decision('BUYER_WITH_QUORUM'))]))).toEqual(['fulfilled', 'fulfilled'])
  })

  it("after a reload (a new registry and signer on the same storage) and with a new fee cap, the decision holds", async () => {
    const tab = await operatorStorage(kv())
    await (await tab()).sign(decision('SELLER_WITH_QUORUM'))
    await expect((await tab()).sign(decision('BUYER_WITH_QUORUM'))).rejects.toThrow('another decision was already signed')
    await expect((await tab(20)).sign(decision('BUYER_WITH_QUORUM'))).rejects.toThrow('another decision was already signed')
    await expect((await tab(20)).sign(decision('SELLER_WITH_QUORUM'))).resolves.toEqual(expect.any(String))
  })

  it("a recovery-file mark written by another tab at the same time keeps the decision, and the decision keeps the mark", async () => {
    const store = kv()
    const tab = await operatorStorage(store)
    const signer = await tab()
    const other = await encryptedRegistry(store, ENTROPY)
    await Promise.all([other.markSaved('esc_v', 'agora'), signer.sign(decision('SELLER_WITH_QUORUM'))])
    expect(await other.records()).toEqual([expect.objectContaining({ recoverySavedAt: 'agora', registration: expect.objectContaining({ decided: { [`${funded.txid}:${funded.vout}`]: expect.stringMatching(/^SELLER_WITH_QUORUM:/) } }) })])
    await expect((await tab()).sign(decision('BUYER_WITH_QUORUM'))).rejects.toThrow('another decision was already signed')
  })
})

describe("escrow signer storage: the stored secret and the browser storage itself", () => {
  const PW = 'correct horse battery'

  it("two tabs creating a signer at once: one secret is stored, the other tab is refused (a get-then-put stores the last one)", async () => {
    const [a, b] = await Promise.all([seal(new Uint8Array(32).fill(7), PW), seal(new Uint8Array(32).fill(8), PW)])
    const store = kv()
    const out = await Promise.allSettled([storeSealed(store, a), storeSealed(store, b)])
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'rejected'])
    expect((out[1] as PromiseRejectedResult).reason.message).toBe('another signer is already stored in this browser')
    expect((await loadSealed(store))!.fingerprint).toBe(a.fingerprint)
  }, 60_000)

  it("the same secret stored again from its backup file (a new password) replaces itself", async () => {
    const store = kv()
    await storeSealed(store, await seal(ENTROPY, PW))
    const again = await seal(ENTROPY, 'another long password')
    await storeSealed(store, again)
    expect(await loadSealed(store)).toEqual(again)
  }, 60_000)

  it("every write to the browser storage asks for strict durability: done means on disk", async () => {
    // A minimal IndexedDB: one object store, requests answered on a later tick, transactions complete after their requests.
    const data = new Map<string, unknown>()
    const opened: { mode: string; options?: IDBTransactionOptions }[] = []
    const later = (f: () => void) => setTimeout(f, 0)
    const db = {
      createObjectStore: () => undefined,
      transaction: (_name: string, mode: string, options?: IDBTransactionOptions) => {
        opened.push({ mode, options })
        const tx: Record<string, unknown> = {}
        let open = 0
        const request = (f: () => unknown) => {
          open++
          const r: Record<string, unknown> = {}
          later(() => { r.result = f(); (r.onsuccess as (() => void) | undefined)?.(); if (--open === 0) later(() => (tx.oncomplete as (() => void) | undefined)?.()) })
          return r
        }
        tx.objectStore = () => ({ get: (k: string) => request(() => data.get(k)), put: (v: unknown, k: string) => request(() => { data.set(k, v); return k }), getAllKeys: () => request(() => [...data.keys()]) })
        return tx
      },
    }
    const previous = (globalThis as { indexedDB?: unknown }).indexedDB
    ;(globalThis as { indexedDB?: unknown }).indexedDB = { open: () => { const r: Record<string, unknown> = { result: db }; later(() => { (r.onupgradeneeded as () => void)(); (r.onsuccess as () => void)() }); return r } }
    try {
      const store = idbStore('durability-test')
      await store.put('a', '1')
      await expect(store.putIf('a', '1', '2')).resolves.toBe(true)
      await expect(store.putIf('a', '1', '3')).resolves.toBe(false)
      await expect(store.get('a')).resolves.toBe('2')
    } finally {
      ;(globalThis as { indexedDB?: unknown }).indexedDB = previous
    }
    const writes = opened.filter((t) => t.mode === 'readwrite')
    expect(writes).toHaveLength(3)
    expect(writes.every((t) => t.options?.durability === 'strict')).toBe(true)
  })
})
