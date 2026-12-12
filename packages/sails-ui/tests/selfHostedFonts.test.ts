/**
 * CTO privacy directive (2026-12-05): fonts are self-hosted, so opening the app sends no request to Google Fonts.
 */
import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

const ROOT = join(__dirname, '..')

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return files(p)
    return /\.(ts|tsx|css|html)$/.test(name) ? [p] : []
  })
}

describe("self-hosted fonts", () => {
  it("no source file or index.html loads fonts from Google", () => {
    const offenders = [...files(join(ROOT, 'src')), join(ROOT, 'index.html')]
      // A text search over source files, not a URL check.
      .filter((p) => {
        const code = readFileSync(p, 'utf8')
        return ['fonts.googleapis', 'fonts.gstatic'].some((host) => code.includes(host))
      })
    expect(offenders).toEqual([])
  })

  it("main.tsx loads Inter and IBM Plex Mono from @fontsource before index.css", () => {
    const main = readFileSync(join(ROOT, 'src', 'main.tsx'), 'utf8')
    for (const font of ['@fontsource/inter/', '@fontsource/ibm-plex-mono/']) {
      expect(main.indexOf(font)).toBeGreaterThan(-1)
      expect(main.indexOf(font)).toBeLessThan(main.indexOf("'./index.css'"))
    }
  })
})
