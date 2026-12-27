import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

// Local rehearsal traces (never pushed) must not reach the product tree. Case-insensitive on purpose: a lower-case grep once
// missed "ENSAIO-LOCAL ONLY" in a product commit.
const FORBIDDEN = new RegExp(['ensa' + 'io', 'dbg\\.' + 'return', 'never ' + 'pushed', 'not for ' + 'push'].join('|'), 'i')
const ROOT = join(__dirname, '..')

describe('no local rehearsal traces in the product tree', () => {
  it('src, tests and the built signer carry none of the rehearsal markers (any letter case)', () => {
    const files = (['src', 'tests', 'dist-escrow-signer'] as const).flatMap((d) =>
      (readdirSync(join(ROOT, d), { recursive: true }) as string[]).filter((f) => /\.(tsx?|css|html|m?js)$/.test(f)).map((f) => join(d, f)),
    ).concat('escrow-signer.html').filter((f) => !f.endsWith('noLocalTraces.test.ts'))
    expect(files.length).toBeGreaterThan(100)
    expect(files.some((f) => f.startsWith('dist-escrow-signer'))).toBe(true)
    const hits = files.filter((f) => FORBIDDEN.test(readFileSync(join(ROOT, f), 'utf8')))
    expect(hits).toEqual([])
  })
  it('the pattern is case-insensitive', () => {
    expect(FORBIDDEN.test('// ' + 'ENSA' + 'IO-LOCAL ONLY')).toBe(true)
  })
})
