// The dependency-tree check of scripts/runtime-image-checks.js (fed to the image on stdin, so it stays one file): the block is run here on a fixture tree.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import * as fs from 'fs'
import * as path from 'path'
import { tmpdir } from 'os'

const source = readFileSync(path.join(__dirname, '..', 'scripts', 'runtime-image-checks.js'), 'utf8')
const block = source.slice(source.indexOf('const readJson ='), source.indexOf('// 6b:'))

function problems(overrides: unknown, wsVersion: string): string[] {
  const root = mkdtempSync(path.join(tmpdir(), 'tree-'))
  const write = (dir: string, manifest: object) => {
    mkdirSync(path.join(root, dir), { recursive: true })
    writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify(manifest))
  }
  write('.', { name: 'app', dependencies: { ethers: '6.17.0' }, overrides })
  write('node_modules/ethers', { name: 'ethers', version: '6.17.0', dependencies: { ws: '8.21.0' } })
  write('node_modules/ws', { name: 'ws', version: wsVersion })
  const failed: string[] = []
  try {
    new Function('fs', 'path', 'root', 'rootRequire', 'pass', 'fail', block)(fs, path, root, require, () => undefined, (_: string, detail: string) => failed.push(detail))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return failed
}

describe("runtime image check: production dependency tree", () => {
  it("fails a version outside the declared range when nothing overrides it", () => {
    expect(problems(undefined, '8.23.0').join()).toMatch(/ws@8\.23\.0 does not satisfy 8\.21\.0/)
  })
  it("accepts the version a global or a direct-parent override declares", () => {
    expect(problems({ ws: '8.23.0' }, '8.23.0')).toEqual([])
    expect(problems({ ethers: { ws: '8.23.0' } }, '8.23.0')).toEqual([])
  })
  it("still fails a copy that does not satisfy the override, even if it satisfies the declared range", () => {
    expect(problems({ ws: '8.23.0' }, '8.21.0').join()).toMatch(/does not satisfy 8\.23\.0/)
  })
  it("the direct-parent override wins over the global one", () => {
    expect(problems({ ws: '8.21.0', ethers: { ws: '8.23.0' } }, '8.23.0')).toEqual([])
  })
})
