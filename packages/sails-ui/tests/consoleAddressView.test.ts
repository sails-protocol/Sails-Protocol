import { addressView } from '../src/lib/console/addressView'

describe("addressView: 'none' only after a read that finished and came back empty", () => {
  it("while the read is pending the card waits, with or without a stale binding", () => {
    expect(addressView('loading', false)).toBe('loading')
    expect(addressView('loading', true)).toBe('loading')
  })
  it("a failed read says it failed and never claims there is no address", () => {
    expect(addressView('failed', false)).toBe('failed')
    expect(addressView('failed', true)).toBe('failed')
  })
  it("a finished read shows the active address, or none when it came back empty", () => {
    expect(addressView('ready', true)).toBe('active')
    expect(addressView('ready', false)).toBe('none')
  })
})
