/** Closing the card on one screen size closes it on the other, with no reload. */
type Card = typeof import('../src/lib/discoveryCard')

// A fresh copy of the module is a fresh page load.
function load(): Card {
  jest.resetModules()
  return require('../src/lib/discoveryCard') as Card
}

/** What one mounted card shows: read on mount, then again on every notice. */
function mount(card: Card) {
  const state = { visible: card.discoveryVisible(), unmount: () => {} }
  state.unmount = card.onDiscoveryChange(() => { state.visible = card.discoveryVisible() })
  return state
}

const stored = new Map<string, string>()
let blocked = false
let full = false
const storage = {
  getItem: (k: string) => { if (blocked) throw new Error('blocked'); return stored.get(k) ?? null },
  setItem: (k: string, v: string) => { if (blocked || full) throw new Error('blocked'); stored.set(k, v) },
}

describe('markets discovery card on both screen sizes', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  beforeAll(() => Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true }))
  afterAll(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else Reflect.deleteProperty(globalThis, 'localStorage') })
  beforeEach(() => { stored.clear(); blocked = false; full = false })

  it('closes on both at once, and stays closed after a reload', () => {
    const card = load()
    const wide = mount(card), phone = mount(card)
    expect([wide.visible, phone.visible]).toEqual([true, true])
    card.dismissDiscovery(Date.now())
    expect([wide.visible, phone.visible]).toEqual([false, false])
    expect(load().discoveryVisible()).toBe(false)
  })

  it('returns on both after the snooze', () => {
    const card = load()
    card.dismissDiscovery(Date.now() - card.DISCOVERY_SNOOZE_DAYS * 86_400_000)
    expect([mount(card).visible, mount(card).visible]).toEqual([true, true])
  })

  it('with storage blocked, closes on both until the next load', () => {
    blocked = true
    const card = load()
    const wide = mount(card), phone = mount(card)
    card.dismissDiscovery(Date.now())
    expect([wide.visible, phone.visible]).toEqual([false, false])
    expect(load().discoveryVisible()).toBe(true)
  })

  it('with an expired dismissal in a full storage, closing still closes both', () => {
    const card = load()
    stored.set(card.DISCOVERY_KEY, new Date(Date.now() - card.DISCOVERY_SNOOZE_DAYS * 86_400_000).toISOString())
    full = true
    const wide = mount(card), phone = mount(card)
    expect([wide.visible, phone.visible]).toEqual([true, true])
    card.dismissDiscovery(Date.now())
    expect([wide.visible, phone.visible]).toEqual([false, false])
  })

  it('an unmounted card is no longer told', () => {
    const card = load()
    const gone = mount(card)
    gone.unmount()
    card.dismissDiscovery(Date.now())
    expect(gone.visible).toBe(true)
  })
})
