import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

// The Market reads the SDK through its public package. One exception, until the link format is a public contract:
// the return-by-navigation transport. The outside signer page (src/escrow-signer/) builds from SDK source on purpose.
const SRC = join(__dirname, '../src')
const ALLOWED = /sails-sdk\/src\/modules\/escrow-signing-transport$/

describe("SDK source imports from the Market", () => {
  it("outside the signer page, only the signing transport module is imported from SDK source", () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.replace(/\\/g, '/').startsWith('escrow-signer/'))
    expect(files.length).toBeGreaterThan(50)
    const offending: string[] = []
    for (const f of files) {
      for (const m of readFileSync(join(SRC, f), 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]*sails-sdk\/src[^'"]*)['"]/g)) {
        if (!ALLOWED.test(m[1]!)) offending.push(`${relative(SRC, join(SRC, f))}: ${m[1]}`)
      }
    }
    expect(offending).toEqual([])
  })
  // The allowed transport module also exports the round functions (check/digest/verify); those read the SOURCE copy's
  // chain registry, which the Market never fills, so they would fail at run time. Only the two link helpers may be imported.
  it("from the allowed transport module only the two link helpers are imported, by name", () => {
    const NAMES = new Set(['escrowSigningFragment', 'readEscrowSigningFragment'])
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.replace(/\\/g, '/').startsWith('escrow-signer/'))
    const bad: string[] = []
    let seen = 0
    for (const f of files) {
      const text = readFileSync(join(SRC, f), 'utf8')
      for (const m of text.matchAll(/import\s+(?:type\s+)?([^'"]*?)\s*from\s*['"]([^'"]*sails-sdk\/src\/modules\/escrow-signing-transport)['"]/g)) {
        seen++
        const clause = m[1]!.trim()
        const named = /^\{([^}]*)\}$/.exec(clause)
        if (!named) { bad.push(`${f}: not a named import (${clause})`); continue }
        for (const n of named[1]!.split(',').map((x) => x.trim().split(/\s+as\s+/)[0]!.trim()).filter(Boolean)) {
          if (!NAMES.has(n)) bad.push(`${f}: ${n}`)
        }
      }
      if (/(?:import\s*\(|require\s*\()\s*['"][^'"]*escrow-signing-transport['"]/.test(text)) bad.push(`${f}: dynamic import of the transport module`)
    }
    expect(seen).toBeGreaterThan(0)
    expect(bad).toEqual([])
  })
})
