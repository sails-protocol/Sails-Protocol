import { readFileSync } from 'fs'
import { join } from 'path'
import { CONSOLE_ROLES } from '../src/pages/dev/consoleExample'

const app = readFileSync(join(__dirname, '../src/App.tsx'), 'utf8')

describe("Sails Console preview", () => {
  it("only exists in development builds: its data is simulated", () => {
    expect(app).toContain("const ConsolePreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/ConsolePreview')")
    expect(app.match(/pages\/dev\/ConsolePreview/g)).toHaveLength(1)
  })

  it("names the missing code and its owner on every screen", () => {
    for (const screen of CONSOLE_ROLES.flatMap((r) => r.screens)) {
      expect(screen.missing.length).toBeGreaterThan(0)
      for (const item of screen.missing) expect(item).toMatch(/\((Principal|Aux 02|CTO\/PO|UI)\)$/)
    }
  })
})
