/**
 * The REAL Gen-2 panel, rendered in a jsdom built by hand, while the network or the node cannot be read before the deposit.
 * The panel's own files are compiled here one by one because it reads import.meta.env (Vite), which Jest's CommonJS cannot;
 * only the client that talks to the node is replaced. The timer is the panel's own: the test only fires it.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import type { Gen2Steps } from '../src/lib/gen2Steps'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom')

const SRC = join(__dirname, '../src')
const getSteps = jest.fn<Promise<unknown>, [string]>()
const loaded = new Map<string, { exports: Record<string, unknown> }>()
function load(file: string): Record<string, unknown> {
  const known = loaded.get(file)
  if (known) return known.exports
  const module = { exports: {} as Record<string, unknown> }
  loaded.set(file, module)
  const source = readFileSync(file, 'utf8').replace(/import\.meta\.env/g, '({} as Record<string, string | undefined>)')
  const code = ts.transpileModule(source, { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
  const from = (id: string): unknown => {
    if (!/^(\.|@\/)/.test(id)) return require(id) // eslint-disable-line @typescript-eslint/no-require-imports
    const base = id.startsWith('@/') ? join(SRC, id.slice(2)) : join(dirname(file), id)
    const path = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find((p) => /\.tsx?$/.test(p) && existsSync(p))
    if (!path) throw new Error(`not found: ${id} from ${file}`)
    return path.startsWith(SRC) ? load(path) : require(path) // eslint-disable-line @typescript-eslint/no-require-imports
  }
  new Function('require', 'module', 'exports', code)(from, module, module.exports)
  return module.exports
}

let win: Window & typeof globalThis
let React: typeof import('react')
let createRoot: typeof import('react-dom/client').createRoot
let act: (fn: () => Promise<void>) => Promise<void>
let Panel: React.ComponentType<Record<string, unknown>>
let t: (key: string) => string
let REFRESH_MS: number
let timers: Array<{ fn: () => void; ms: number }> = []
let root: ReturnType<typeof createRoot> | null = null

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  win = dom.window
  const g = globalThis as unknown as Record<string, unknown>
  for (const k of ['document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage', 'location']) {
    Object.defineProperty(g, k, { value: (win as unknown as Record<string, unknown>)[k], configurable: true, writable: true })
  }
  g.window = win
  g.IS_REACT_ACT_ENVIRONMENT = true
  win.setInterval = ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }) as unknown as typeof win.setInterval
  loaded.set(join(SRC, 'lib/sailsClient.ts'), { exports: { sailsClient: { settlement: { getSteps, gen2: {} } } } })
  /* eslint-disable @typescript-eslint/no-require-imports */
  React = require('react'); createRoot = require('react-dom/client').createRoot; act = require('react').act
  /* eslint-enable @typescript-eslint/no-require-imports */
  const panel = load(join(SRC, 'components/trade/Gen2EscrowPanel.tsx'))
  Panel = panel.Gen2EscrowPanel as typeof Panel
  REFRESH_MS = panel.REFRESH_MS as number
  t = load(join(SRC, 'i18n/index.ts')).t as typeof t
})
beforeEach(() => { getSteps.mockReset(); timers = [] })
afterEach(async () => { await act(async () => { root?.unmount() }); root = null; win.document.body.innerHTML = '' })
afterAll(() => { win?.close() })

const ADDRESS = 'bcrt1ptestaddress'
const steps = (patch: Partial<Gen2Steps> = {}) => ({
  status: 'CREATED', policyReady: true, deposit: { address: ADDRESS, amount: '0.00100000', asset: 'BTC' }, depositRefusal: null, depositMismatch: null, depositObserved: null,
  funded: null, spend: null, roles: (['SELLER', 'BUYER', 'ARBITER_1'] as const).map((role) => ({ role, next: 'wait-for-funding', signed: [], pending: [] })), ...patch,
})
const text = () => win.document.body.textContent ?? ''
const mount = async (role = 'SELLER') => {
  const el = win.document.body.appendChild(win.document.createElement('div'))
  root = createRoot(el)
  await act(async () => { root!.render(React.createElement(Panel, { tradeId: 't1', escrowId: 'e1', role, partiesPaid: false })) })
}
/** The panel's own timer comes round. Nobody touches the screen. */
const timerFires = async () => {
  const own = timers.filter((x) => x.ms === REFRESH_MS)
  expect(own).toHaveLength(1)
  await act(async () => { own[0]!.fn() })
}
const SELLER = () => t('escrow.gen2.deposit.notChecked.seller')
const BUYER = () => t('escrow.gen2.deposit.notChecked.buyer')
const OTHER = () => t('escrow.gen2.deposit.notChecked.other')

describe('the network could not be read before the deposit', () => {
  it('the screen that says it updates on its own does: the timer reads again and the address comes back with no click', async () => {
    getSteps.mockResolvedValue(steps({ depositCheckUnavailable: true }))
    await mount()
    expect(text()).toContain(SELLER())
    expect(text()).not.toContain(ADDRESS)
    const before = getSteps.mock.calls.length
    await timerFires()
    expect(getSteps).toHaveBeenCalledTimes(before + 1)
    expect(text()).toContain(SELLER())
    getSteps.mockResolvedValue(steps({ depositCheckUnavailable: false }))
    await timerFires()
    expect(getSteps).toHaveBeenCalledTimes(before + 2)
    expect(text()).toContain(ADDRESS)
    expect(text()).not.toContain(SELLER())
  })
  it('each reader has one text: the seller, the buyer and anyone else', async () => {
    for (const [role, mine] of [['SELLER', SELLER()], ['BUYER', BUYER()], ['ARBITER_1', OTHER()]] as const) {
      getSteps.mockResolvedValue(steps({ depositCheckUnavailable: true }))
      await mount(role)
      expect([SELLER(), BUYER(), OTHER()].filter((x) => text().includes(x))).toEqual([mine])
      expect(text()).not.toContain(t('escrow.gen2.deposit.none'))
      expect(text()).not.toContain(ADDRESS)
      await act(async () => { root!.unmount() }); win.document.body.innerHTML = ''; root = null
    }
  })
  it('with another refusal of the address, the failed read is told first', async () => {
    getSteps.mockResolvedValue(steps({ deposit: null, depositRefusal: { code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' }, depositCheckUnavailable: true }))
    await mount()
    const refusal = text().indexOf(t('escrow.gen2.fee.tooHigh'))
    expect(text().indexOf(SELLER())).toBeGreaterThan(-1)
    expect(refusal).toBeGreaterThan(text().indexOf(SELLER()))
  })
  it('a cancelled trade still tells the seller not to send again', async () => {
    getSteps.mockResolvedValue(steps({ deposit: null, depositRefusal: { code: 'TRADE_CANCELLED' }, depositCheckUnavailable: true }))
    await mount()
    expect(text()).toContain(SELLER())
    expect(text()).not.toContain(ADDRESS)
  })
  it('a closed escrow shows none of the texts, and never says there was no deposit', async () => {
    for (const status of ['COMPLETED', 'REFUNDED', 'SPLIT']) {
      getSteps.mockResolvedValue(steps({ status, depositCheckUnavailable: true }))
      await mount()
      for (const x of [SELLER(), BUYER(), OTHER(), t('escrow.gen2.deposit.none')]) expect(text()).not.toContain(x)
      await act(async () => { root!.unmount() }); win.document.body.innerHTML = ''; root = null; timers = []
    }
  })
  it('an older node, without the field, keeps the address on screen', async () => {
    getSteps.mockResolvedValue(steps())
    await mount()
    await timerFires()
    expect(text()).toContain(ADDRESS)
    expect(text()).not.toContain(SELLER())
  })
})

describe('the whole read of the steps failed', () => {
  it('on the timer: the address and the amount read before leave the screen, and come back only with a new answer', async () => {
    getSteps.mockResolvedValue(steps())
    await mount()
    expect(text()).toContain(ADDRESS)
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timerFires()
    expect(text()).not.toContain(ADDRESS)
    expect(text()).not.toContain('0,001')
    expect(win.document.querySelector(`[aria-label="${t('escrow.funding.copyAddress')}"]`)).toBeNull()
    expect(text()).toContain(SELLER())
    expect(text()).not.toContain(t('escrow.gen2.deposit.none'))
    const other = 'bcrt1panotheraddress'
    getSteps.mockResolvedValue(steps({ deposit: { address: other, amount: '0.00100000', asset: 'BTC' } }))
    await timerFires()
    expect(text()).toContain(other)
    expect(text()).not.toContain(SELLER())
  })
  it('on the button too', async () => {
    getSteps.mockResolvedValue(steps())
    await mount()
    getSteps.mockRejectedValue(new Error('unreachable'))
    const button = [...win.document.querySelectorAll('button')].find((b) => b.textContent === t('escrow.gen2.refresh'))!
    await act(async () => { button.click() })
    expect(text()).not.toContain(ADDRESS)
    expect(text()).toContain(SELLER())
  })
  it('a deposit already seen stays seen: the seller keeps reading not to send again', async () => {
    getSteps.mockResolvedValue(steps({ depositObserved: 'detected' }))
    await mount()
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timerFires()
    expect(text()).toContain(t('escrow.gen2.deposit.doNotResend'))
    expect(text()).not.toContain(SELLER())
    expect(text()).not.toContain(ADDRESS)
  })
  it('once the deposit is bound, or before there is an address, it adds no deposit text', async () => {
    for (const patch of [{ funded: { txid: 'a'.repeat(64), vout: 0 }, depositChain: { confirmations: 3, required: 1 } }, { policyReady: false, deposit: null }] as Partial<Gen2Steps>[]) {
      getSteps.mockResolvedValue(steps(patch))
      await mount()
      getSteps.mockRejectedValue(new Error('unreachable'))
      await timerFires()
      for (const x of [SELLER(), BUYER(), OTHER()]) expect(text()).not.toContain(x)
      await act(async () => { root!.unmount() }); win.document.body.innerHTML = ''; root = null; timers = []
    }
  })
  it('after a rate limit the clock stays quiet until the time the node asked for, then reads again', async () => {
    getSteps.mockResolvedValue(steps())
    await mount()
    const now = jest.spyOn(Date, 'now')
    try {
      const start = 1_800_000_000_000
      now.mockReturnValue(start)
      getSteps.mockRejectedValue(Object.assign(new Error('slow down'), { statusCode: 429, retryAfterMs: 45_000 }))
      await timerFires()
      const calls = getSteps.mock.calls.length
      now.mockReturnValue(start + 44_999)
      await timerFires()
      expect(getSteps).toHaveBeenCalledTimes(calls)
      getSteps.mockResolvedValue(steps())
      now.mockReturnValue(start + 45_000)
      await timerFires()
      expect(getSteps).toHaveBeenCalledTimes(calls + 1)
      expect(text()).toContain(ADDRESS)
    } finally { now.mockRestore() }
  })
  it('with no address because the node refused it, the seller is still told not to send', async () => {
    getSteps.mockResolvedValue(steps({ deposit: null, depositRefusal: { code: 'TRADE_CANCELLED' } }))
    await mount()
    expect(text()).not.toContain(SELLER())
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timerFires()
    expect(text()).toContain(SELLER())
  })
})
