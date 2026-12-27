/**
 * The signer page mounted and driven by its buttons, on a DOM small enough to live here (the unit project runs without one): the
 * recovery file is marked as kept only by the person, and the locked signer opens again with its own words. Test entropy only.
 */
import * as bitcoin from 'bitcoinjs-lib'
import { gen2PublicPolicyV2, type Gen2PublicPolicy } from '../../sails-sdk/src/modules/gen2-escrow'
import { gen2DepositRecordSigningRequest } from '../../sails-sdk/src/modules/gen2-escrow-verifier'
import { Gen2Signer } from '../../sails-sdk/src/modules/gen2-signer'
import { encryptedRegistry, fingerprintOf, loadSealed, open, phraseOf, seal, seedOf, storeSealed, type KeyValue } from '../src/escrow-signer/vault'
import { T } from '../src/escrow-signer/texts'

class El {
  children: (El | string)[] = []; attrs: Record<string, string> = {}; handlers: Record<string, ((e: unknown) => unknown)[]> = {}
  parentElement: El | null = null; value = ''; disabled = false; hidden = false; readOnly = false; id = ''; className = ''; files: { text(): Promise<string> }[] = []
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) { this.attrs[k] = v; if (k === 'value') this.value = v }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  removeAttribute(k: string) { delete this.attrs[k] }
  append(...c: (El | string)[]) { for (const x of c) { if (x instanceof El) x.parentElement = this; this.children.push(x) } }
  replaceChildren(...c: (El | string)[]) { this.children = []; this.append(...c) }
  get textContent(): string { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('') }
  set textContent(t: string) { this.children = t ? [t] : [] }
  addEventListener(k: string, f: (e: unknown) => unknown) { (this.handlers[k] ??= []).push(f) }
  all(): El[] { return this.children.flatMap((c) => (c instanceof El ? [c, ...c.all()] : [])) }
  querySelectorAll(s: string) { return this.all().filter((e) => s.split(', ').some((x) => (x === 'p.error' ? e.tag === 'p' && e.attrs.class === 'error' : e.tag === x))) }
  querySelector(s: string) { return this.querySelectorAll(s)[0] ?? null }
  focus() {}
  click() { if (this.tag === 'a') downloads.push(this.attrs.download!); else if (!this.disabled) this.handlers.click?.forEach((f) => void f({})) }
}
let downloads: string[] = [], left: string[] = []
const MARKET = 'http://localhost:5240/trade', ESC = 'esc_screens_1', OLD = 'senha antiga de teste', NEW = 'senha nova de teste'
const ENTROPY = new Uint8Array(32).fill(2), OTHER = new Uint8Array(32).fill(8)

const kv = (): KeyValue & { raw: Map<string, string> } => {
  const raw = new Map<string, string>()
  return {
    raw, get: async (k) => raw.get(k), put: async (k, v) => { raw.set(k, v) }, keys: async (p) => [...raw.keys()].filter((k) => k.startsWith(p)),
    putIf: async (k, expected, v) => { if (raw.get(k) !== expected) return false; raw.set(k, v); return true },
  }
}

const g = globalThis as unknown as Record<string, unknown>
const before: Record<string, PropertyDescriptor | undefined> = {}
let boot: typeof import('../src/escrow-signer/app').boot
beforeAll(async () => {
  const win = {}
  const put = (k: string, value: unknown) => { before[k] = Object.getOwnPropertyDescriptor(g, k); Object.defineProperty(g, k, { value, configurable: true, writable: true }) }
  put('document', { createElement: (t: string) => new El(t), createElementNS: (_n: string, t: string) => new El(t) })
  put('window', Object.assign(win, { top: win, self: win }))
  put('location', { replace: (u: string) => { left.push(u) }, reload: () => {} })
  put('MutationObserver', class { observe() {} })
  // What the signer build fixes (vite.escrow-signer.config.ts); read when the modules load, so they load after this.
  put('__ESCROW_SIGNER_NETWORK__', 'regtest'); put('__ESCROW_SIGNER_RETURN_TO__', [MARKET]); put('__ESCROW_SIGNER_LOCALHOST__', true)
  jest.resetModules()
  boot = (await import('../src/escrow-signer/app')).boot
})
afterAll(() => { for (const [k, d] of Object.entries(before)) if (d) Object.defineProperty(g, k, d); else delete g[k] })
beforeEach(() => { downloads = []; left = [] })

let root: El
const until = async (what: string, ok: () => unknown) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)) } throw new Error(`never: ${what}\n${root.textContent}`) }
const title = () => root.querySelector('h1')?.textContent
const at = (t: string) => until(`screen "${t}"`, () => title() === t)
const btn = (t: string) => root.querySelectorAll('button').find((b) => b.textContent === t)
/** Clicks as a person does: only a button that is there and enabled. */
const press = async (t: string) => { await until(`button "${t}"`, () => btn(t) && !btn(t)!.disabled); btn(t)!.click() }
const type = (i: number, v: string) => { root.querySelectorAll('input, textarea')[i]!.value = v }
const page = async (store: KeyValue, request: unknown = null) => { root = new El('main'); await boot(root as unknown as HTMLElement, store, request) }
const unlock = async (password = OLD) => { await at(T.unlockTitle); type(0, password); await press(T.unlock) }

/** A seller's signer with one registered escrow, and the transaction that pays it. */
async function world() {
  const store = kv()
  await storeSealed(store, await seal(ENTROPY, OLD))
  const none = { get: async () => undefined, update: async (_id: string, f: (x: undefined) => never) => f(undefined), list: async () => [] }
  const own = new Gen2Signer(seedOf(ENTROPY), await encryptedRegistry(store, ENTROPY), { maxFeeRateSatPerVb: 10 })
  const roles = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
  const k = await Promise.all(roles.map((r, i) => (r === 'SELLER' ? own : new Gen2Signer(new Uint8Array(32).fill(i + 20), none as never, { maxFeeRateSatPerVb: 10 })).leafKeys(ESC, 'regtest', r)))
  const pub: Gen2PublicPolicy = gen2PublicPolicyV2('regtest', { buyer: k[0], seller: k[1], arbiters: [k[2], k[3], k[4]] })
  await own.registerPublic(ESC, 'regtest', 'SELLER', pub)
  const tx = new bitcoin.Transaction(); tx.addInput(Buffer.alloc(32, 9), 0); tx.addOutput(Buffer.from(pub.outputScript, 'hex'), 100_000n)
  const request = (returnTo?: string) => gen2DepositRecordSigningRequest(ESC, pub, 'regtest', 'SELLER', tx.toHex(), { expiresAt: new Date(Date.now() + 600_000).toISOString(), ...(returnTo ? { returnTo } : {}) })
  const record = async () => (await (await encryptedRegistry(store, ENTROPY)).records())[0]!
  return { store, tx, request, record }
}
const file = `${ESC}-recovery.json`
const answerOf = (url: string) => JSON.parse(Buffer.from(url.split('#res=')[1]!, 'base64url').toString('utf8'))

describe('the recovery file is marked as kept only when the person says so', () => {
  it('deposit recorded by hand: the download marks nothing; leaving keeps the deposit and the warning; the confirmation marks', async () => {
    const w = await world()
    await page(w.store); await unlock()
    await press(T.recordDeposit); await at(T.depositTitle); type(0, w.tx.toHex()); await press(T.recordAndDownload)
    await at(T.recoveryKeepTitle)
    expect(downloads).toEqual([file])
    expect(btn(T.recoveryKept)!.disabled).toBe(true) // a click aimed at the previous screen never confirms
    await press(T.recoveryAgain)
    expect(downloads).toEqual([file, file])
    expect(await w.record()).toMatchObject({ registration: { funded: { txid: w.tx.getId() } } })
    expect((await w.record()).recoverySavedAt).toBeUndefined()
    await press(T.continueUnconfirmed); await at(T.escrows)
    expect((await w.record()).recoverySavedAt).toBeUndefined()
    expect(root.textContent).toContain(T.notCovered); expect(root.textContent).toContain(T.uncoveredBanner(1))
    // Later, from the list: download again and confirm.
    await press(T.downloadRecovery); await at(T.recoveryKeepTitle)
    expect((await w.record()).recoverySavedAt).toBeUndefined()
    await press(T.recoveryKept); await at(T.escrows)
    const saved = (await w.record()).recoverySavedAt!
    expect(root.textContent).toContain(T.savedAt(saved)); expect(root.textContent).not.toContain(T.notCovered)
    // Downloading once more and leaving does not take the confirmation back.
    await press(T.downloadRecovery); await at(T.recoveryKeepTitle); await press(T.continueUnconfirmed); await at(T.escrows)
    expect((await w.record()).recoverySavedAt).toBe(saved)
  }, 60_000)

  it('request from the Market: the answer waits for the person, with or without the confirmation; closing the page loses nothing', async () => {
    const w = await world()
    await page(w.store, w.request(MARKET)); await unlock(); await press(T.confirm); await at(T.recoveryKeepTitle)
    expect(downloads).toEqual([file]); expect(left).toEqual([])
    // The page closed here: the deposit is recorded, nothing says the file was kept, and the same request answers again.
    await page(w.store); await unlock(); await at(T.escrows)
    expect(root.textContent).toContain(T.notCovered)
    await page(w.store, w.request(MARKET)); await unlock(); await press(T.confirm); await press(T.returnUnconfirmed)
    expect(left).toHaveLength(1); expect(left[0]!.startsWith(`${MARKET}#res=`)).toBe(true)
    expect(answerOf(left[0]!)).toMatchObject({ escrowId: ESC, status: 'signed', payload: { txid: w.tx.getId(), vout: 0 } })
    expect((await w.record()).recoverySavedAt).toBeUndefined()
    await page(w.store, w.request(MARKET)); await unlock(); await press(T.confirm); await press(T.recoveryKept)
    await until('return to the Market', () => left.length === 2)
    expect(answerOf(left[1]!).payload).toEqual({ txid: w.tx.getId(), vout: 0 })
    expect((await w.record()).recoverySavedAt).toBeTruthy()
  }, 60_000)

  it('request opened without a return: the answer file comes only after the recovery file screen', async () => {
    const w = await world()
    await page(w.store, w.request()); await unlock(); await press(T.confirm); await at(T.recoveryKeepTitle)
    expect(downloads).toEqual([file])
    await press(T.continueUnconfirmed); await at(T.signedRequest)
    expect(downloads).toEqual([file, `${ESC}-seller-resposta.json`]); expect(left).toEqual([])
    expect((await w.record()).recoverySavedAt).toBeUndefined()
  }, 60_000)

  it('a confirmation that could not be stored says so, stays on the screen and is not shown as kept', async () => {
    const w = await world()
    await page(w.store); await unlock()
    await press(T.recordDeposit); await at(T.depositTitle); type(0, w.tx.toHex()); await press(T.recordAndDownload); await at(T.recoveryKeepTitle)
    const { put, putIf } = w.store
    w.store.put = async () => { throw new Error('disk') }; w.store.putIf = async () => { throw new Error('disk') }
    await press(T.recoveryKept)
    await until('storage error', () => root.textContent.includes(T.recoveryKeptFailed))
    expect(title()).toBe(T.recoveryKeepTitle)
    Object.assign(w.store, { put, putIf })
    expect((await w.record()).recoverySavedAt).toBeUndefined()
    await press(T.recoveryKept); await at(T.escrows)
    expect((await w.record()).recoverySavedAt).toBeTruthy()
  }, 60_000)
})

describe('locked signer opened with its own words', () => {
  it("another signer's words are refused before any new password, and nothing kept here changes", async () => {
    const w = await world(), kept = new Map(w.store.raw)
    await page(w.store, w.request(MARKET)); await at(T.unlockTitle)
    await press(T.forgotPassword); await at(T.forgotTitle)
    type(0, phraseOf(OTHER).join(' ')); await press(T.continue)
    expect(root.textContent).toContain(T.phraseOfAnother); expect(title()).toBe(T.forgotTitle)
    type(0, 'palavras que não existem'); await press(T.continue)
    expect(root.textContent).toContain(T.phraseInvalid)
    // Back is always the password screen, never the one that creates a signer; the request still waits there.
    await press(T.back); await at(T.unlockTitle)
    expect(root.textContent).toContain(T.pendingRequest); expect(btn(T.create)).toBeUndefined()
    expect(w.store.raw).toEqual(kept)
  }, 60_000)

  it('its own words: the old password works until the new one is stored; escrows and the waiting request stay, and nothing is signed alone', async () => {
    const w = await world(), before = w.store.raw.get([...w.store.raw.keys()].find((k) => w.store.raw.get(k)!.includes('ciphertext') && w.store.raw.get(k)!.includes('fingerprint'))!)
    await page(w.store, w.request(MARKET)); await at(T.unlockTitle)
    await press(T.forgotPassword); await at(T.forgotTitle); type(0, phraseOf(ENTROPY).join(' ')); await press(T.continue); await at(T.passwordTitle)
    expect(JSON.stringify(await loadSealed(w.store))).toBe(JSON.stringify(JSON.parse(before!)))
    await press(T.back); await at(T.unlockTitle)
    await expect(open((await loadSealed(w.store))!, OLD)).resolves.toEqual(ENTROPY)
    await press(T.forgotPassword); await at(T.forgotTitle); type(0, phraseOf(ENTROPY).join(' ')); await press(T.continue); await at(T.passwordTitle)
    type(0, NEW); type(1, NEW); await press(T.continue)
    // The waiting request goes through the same review; it records and answers nothing before the person confirms.
    await at(T.depositTitle)
    expect(btn(T.confirm)!.disabled).toBe(true); expect(left).toEqual([]); expect(downloads).toEqual([])
    expect((await w.record()).registration.funded).toBeUndefined()
    const now = (await loadSealed(w.store))!
    expect(now.fingerprint).toBe(fingerprintOf(ENTROPY))
    await expect(open(now, NEW)).resolves.toEqual(ENTROPY); await expect(open(now, OLD)).rejects.toThrow('wrong password')
    // Opened again with the new password, the escrow kept here is still there.
    await page(w.store); await unlock(NEW); await at(T.escrows)
    expect(root.textContent).toContain(ESC)
  }, 60_000)
})
