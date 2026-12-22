import * as fs from 'fs'
import * as path from 'path'

const PKG = path.join(__dirname, '..')

// The package ships two entries: '.' and './bitcoin'. './bitcoin' exposes only registerBitcoinEscrowChain; the
// workspace-internal Bitcoin entry (src/workspace-bitcoin.ts) never ships, and the main entry reaches no gen2 module.
describe("published entries: '.' and './bitcoin', never the workspace-internal Bitcoin entry", () => {
  it("package.json exports '.' and './bitcoin' (with types) and publishes only dist", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
    expect(Object.keys(pkg.exports)).toEqual(['.', './bitcoin'])
    expect(pkg.exports['./bitcoin']).toEqual({ types: './dist/bitcoin.d.ts', import: './dist/bitcoin.mjs', require: './dist/bitcoin.js' })
    expect(pkg.typesVersions).toEqual({ '*': { bitcoin: ['./dist/bitcoin.d.ts'] } })
    expect(pkg.files).toEqual(['dist'])
  })

  it("tsup builds the two entries over one shared chunk", () => {
    const cfg = fs.readFileSync(path.join(PKG, 'tsup.config.ts'), 'utf8')
    expect(cfg.match(/entry:\s*\{([^}]*)\}/)?.[1].trim()).toBe("index: 'src/index.ts', bitcoin: 'src/bitcoin.ts'")
    expect(cfg).toMatch(/splitting:\s*true/)
    expect(cfg).not.toMatch(/workspace-bitcoin/)
  })

  it("the bitcoin entry exports only registerBitcoinEscrowChain", () => {
    const src = fs.readFileSync(path.join(PKG, 'src/bitcoin.ts'), 'utf8')
    expect(src.match(/^export .*$/gm)).toEqual(["export { registerBitcoinEscrowChain } from './modules/gen2-escrow-verifier'"])
    expect(src).not.toMatch(/globalThis/)
  })

  it("the public entry does not import the internal entry", () => {
    const index = fs.readFileSync(path.join(PKG, 'src/index.ts'), 'utf8')
    expect(index).not.toMatch(/from\s*['"][^'"]*(workspace-bitcoin|gen2-|\.\/bitcoin)/)
  })
})
