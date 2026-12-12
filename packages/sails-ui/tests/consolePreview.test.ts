import { readFileSync } from 'fs'
import { join } from 'path'
import { explorerTxUrl } from '../src/lib/explorerLinks'
import { CONSOLE_ROLES } from '../src/pages/dev/consoleExample'

const app = readFileSync(join(__dirname, '../src/App.tsx'), 'utf8')

describe("Sails Console preview", () => {
  it("only exists in development builds: its data is simulated", () => {
    expect(app).toContain("const ConsolePreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/ConsolePreview')")
    expect(app.match(/pages\/dev\/ConsolePreview/g)).toHaveLength(1)
  })

  it("gives each role its own address, outside the Market shell", () => {
    const route = app.indexOf('path="/dev/console/:roleId"')
    expect(route).toBeGreaterThan(-1)
    expect(route).toBeLessThan(app.indexOf('<Route element={<Layout />}>'))
  })

  it("follows the official flow: every interface starts at entry; paid roles have a wallet before receivables; internal roles have none", () => {
    for (const role of CONSOLE_ROLES) {
      expect(role.screens[0].id).toBe('enter')
      const ids = role.screens.map((s) => s.id)
      const paid = role.id !== 'treasury' && role.id !== 'admin'
      expect(ids.includes('wallet')).toBe(paid)
      if (paid) expect(ids.indexOf('wallet')).toBeLessThan(ids.indexOf('receivables'))
    }
  })

  it("names the missing code and its owner on every screen", () => {
    for (const screen of CONSOLE_ROLES.flatMap((r) => r.screens)) {
      expect(screen.missing.length).toBeGreaterThan(0)
      for (const item of screen.missing) expect(item).toMatch(/\((Principal|Aux 01|Aux 02|CTO\/PO|UI)\)$/)
    }
  })
})

describe("Sails Console statements", () => {
  const entries = CONSOLE_ROLES.flatMap((r) => r.screens).flatMap((s) => s.blocks).flatMap((b) => (b.kind === 'statement' ? b.entries : []))

  it("never invents a hash for what is only scheduled", () => {
    const unsent = entries.filter((e) => e.stage < 2)
    expect(unsent.length).toBeGreaterThan(0)
    for (const e of unsent) expect(e.txid).toBeUndefined()
    for (const e of entries.filter((e) => e.stage >= 2)) expect(e.txid).toBeDefined()
  })

  it("covers the four payout states", () => {
    expect(new Set(entries.map((e) => e.stage))).toEqual(new Set([0, 1, 2, 3]))
  })

  it("links every sent entry, confirmed or not", () => {
    for (const e of entries.filter((e) => e.txid)) expect(explorerTxUrl(e.network, e.txid)).not.toBeNull()
  })
})
