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
})
