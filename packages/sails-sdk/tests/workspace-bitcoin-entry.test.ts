import * as fs from 'fs'
import * as path from 'path'

const PKG = path.join(__dirname, '..')

// The workspace-internal Bitcoin entry must never ship: the package exports only '.', publishes only dist/, and tsup
// builds dist/ from src/index.ts alone, which reaches no internal or gen2 module.
describe("workspace-internal Bitcoin entry is not part of the published package", () => {
  it("package.json exports only '.' and publishes only dist", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
    expect(Object.keys(pkg.exports)).toEqual(['.'])
    expect(pkg.files).toEqual(['dist'])
  })

  it("tsup builds from src/index.ts only", () => {
    const cfg = fs.readFileSync(path.join(PKG, 'tsup.config.ts'), 'utf8')
    expect(cfg.match(/entry:\s*\[([^\]]*)\]/)?.[1].trim()).toBe("'src/index.ts'")
  })

  it("the public entry does not import the internal entry", () => {
    const index = fs.readFileSync(path.join(PKG, 'src/index.ts'), 'utf8')
    expect(index).not.toMatch(/from\s*['"][^'"]*(workspace-bitcoin|gen2-)/)
  })
})
