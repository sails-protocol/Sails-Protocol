// The strict image tree verifier (scripts/image-tree-verify.js, DEP-024). Each test builds a small production tree
// in a temporary directory, applies ONE mutation and requires the verifier to fail for the expected reason, not
// merely to fail. The mutants are the ones of the DEP-040 measurement (M0-M5c) plus the checks added for DEP-024
// (MD1 drift, MB1 .bin, MO1 omit-optional, MR1 client-runtime-utils, MS1 symlink escape, MP1 platform optional).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { verify, checkDockerfile, GLOBAL_REPORT_LINE } = require('../scripts/image-tree-verify.js')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('fs')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require('os')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('path')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeCrypto = require('crypto')

type Finding = { sev: string; code: string; path: string; detail: string }
type Platform = { os: string; cpu: string; libc: string }

const LINUX_X64: Platform = { os: 'linux', cpu: 'x64', libc: 'glibc' }
const canTestPermissions = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

const lockFixture = () => ({
  lockfileVersion: 3,
  packages: {
    '': {
      name: 'fixture',
      dependencies: { a: '1.0.0', pg: '8.0.0', '@prisma/client': '7.0.0', '@prisma/adapter-pg': '7.0.0', '@prisma/client-runtime-utils': '7.0.0', 'bare-runtime': '1.0.0', '@x/sdk': '1.0.0' },
      devDependencies: { jest: '1.0.0', prisma: '7.0.0' },
      workspaces: ['packages/*']
    },
    'packages/sdk': { name: '@x/sdk', version: '1.0.0', dependencies: { b: '1.0.0', n: '2.0.0' } },
    'packages/sdk/node_modules/n': { version: '2.0.0' },
    'node_modules/@x/sdk': { resolved: 'packages/sdk', link: true },
    'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
    'node_modules/b': { version: '1.0.0' },
    'node_modules/c': { version: '1.0.0' },
    'node_modules/pg': { version: '8.0.0' },
    'node_modules/@prisma/client': { version: '7.0.0', peerDependencies: { prisma: '>=5' }, peerDependenciesMeta: { prisma: { optional: true } } },
    'node_modules/@prisma/adapter-pg': { version: '7.0.0' },
    'node_modules/@prisma/client-runtime-utils': { version: '7.0.0' },
    'node_modules/prisma': { version: '7.0.0', dev: true, dependencies: { mysql2: '3.24.4' } },
    'node_modules/mysql2': { version: '3.24.4' },
    'node_modules/jest': { version: '1.0.0', dev: true },
    'node_modules/bare-runtime': {
      version: '1.0.0',
      optionalDependencies: { 'bare-runtime-linux-x64': '1.0.0', 'bare-runtime-linux-arm64': '1.0.0', 'bare-runtime-darwin-arm64': '1.0.0' }
    },
    'node_modules/bare-runtime-linux-x64': { version: '1.0.0', optional: true, os: ['linux'], cpu: ['x64'] },
    'node_modules/bare-runtime-linux-arm64': { version: '1.0.0', optional: true, os: ['linux'], cpu: ['arm64'] },
    'node_modules/bare-runtime-darwin-arm64': { version: '1.0.0', optional: true, os: ['darwin'], cpu: ['arm64'] }
  }
})

type Fixture = { root: string; app: string; lockPath: string; globalRoot: string; run: (extra?: Record<string, unknown>) => { ok: boolean; findings: Finding[]; summary: Record<string, unknown> } }

const writeJson = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)) }
const writePackage = (dir: string, name: string, version: string) => {
  writeJson(path.join(dir, 'package.json'), { name, version })
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {}\n')
}

// Builds the image tree the lock above expects for the given platform (the "baseline").
function buildImage(platform: Platform = LINUX_X64): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-tree-'))
  const app = path.join(root, 'app')
  const globalRoot = path.join(root, 'global', 'node_modules')
  const lockPath = path.join(root, 'package-lock.json')
  writeJson(path.join(app, 'package.json'), { name: 'fixture', version: '0.0.0' })
  writeJson(lockPath, lockFixture())
  const nm = path.join(app, 'node_modules')
  const plain: Array<[string, string]> = [['a', '1.0.0'], ['b', '1.0.0'], ['c', '1.0.0'], ['pg', '8.0.0'], ['@prisma/client', '7.0.0'], ['@prisma/adapter-pg', '7.0.0'], ['@prisma/client-runtime-utils', '7.0.0'], ['bare-runtime', '1.0.0'], [`bare-runtime-${platform.os}-${platform.cpu}`, '1.0.0']]
  for (const [name, version] of plain) writePackage(path.join(nm, name), name, version)
  writePackage(path.join(app, 'packages', 'sdk'), '@x/sdk', '1.0.0')
  writePackage(path.join(app, 'packages', 'sdk', 'node_modules', 'n'), 'n', '2.0.0')
  fs.mkdirSync(path.join(nm, '@x'), { recursive: true })
  fs.symlinkSync(path.join(app, 'packages', 'sdk'), path.join(nm, '@x', 'sdk'), 'junction')
  fs.mkdirSync(globalRoot, { recursive: true })
  const run = (extra: Record<string, unknown> = {}) => verify({ app, lockPath, globalRoots: [globalRoot], platform, workspaces: ['packages/sdk'], ...extra })
  return { root, app, lockPath, globalRoot, run }
}

const failures = (r: { findings: Finding[] }) => r.findings.filter(f => f.sev === 'FAIL')
const codes = (r: { findings: Finding[] }, sev = 'FAIL') => r.findings.filter(f => f.sev === sev).map(f => f.code)

describe("image tree verifier (DEP-024)", () => {
  const roots: string[] = []
  const image = (platform?: Platform) => { const f = buildImage(platform); roots.push(f.root); return f }
  afterEach(() => {
    for (const root of roots.splice(0)) {
      try { for (const dir of ['app/node_modules/pg', 'app/node_modules/zz-hidden/node_modules']) { const p = path.join(root, dir); if (fs.existsSync(p)) fs.chmodSync(p, 0o755) } } catch { /* best effort */ }
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("passes on a clean tree that matches the lock (baseline)", () => {
    const f = image()
    const r = f.run()
    expect(failures(r)).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.summary.expectedCopies).toBeGreaterThan(5)
  })

  it("does not fail on an extraneous dev package that the lock knows (reported, not failed)", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'jest'), 'jest', '1.0.0')
    const r = f.run()
    expect(r.ok).toBe(true)
    expect(codes(r, 'REPORT')).toContain('EXTRANEOUS')
  })

  it("M0: the forbidden package in its normal place fails as forbidden and as drift", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
    expect(codes(r)).toContain('DRIFT_VERSION')
  })

  it("M1: a forbidden package nested under another package fails and the lock does not know the path", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'pg', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
    expect(codes(r)).toContain('DRIFT_NOT_IN_LOCK')
  })

  it("M2: a symlink to a copy outside the allowed targets fails as an external symlink", () => {
    const f = image()
    const outside = path.join(f.root, 'opt', 'vuln', 'mysql2')
    writePackage(outside, 'mysql2', '3.15.3')
    fs.symlinkSync(outside, path.join(f.app, 'node_modules', 'zz-linked'), 'junction')
    const r = f.run()
    expect(codes(r)).toContain('EXTERNAL_SYMLINK')
  })

  it("MS1: a symlink to another directory inside the application (dist) is not an allowed target", () => {
    const f = image()
    fs.mkdirSync(path.join(f.app, 'dist'), { recursive: true })
    writePackage(path.join(f.app, 'dist', 'pkg'), 'dist-pkg', '1.0.0')
    fs.symlinkSync(path.join(f.app, 'dist', 'pkg'), path.join(f.app, 'node_modules', 'zz-dist'), 'junction')
    const r = f.run()
    expect(codes(r)).toContain('EXTERNAL_SYMLINK')
  })

  it("a symlink cycle back to a node_modules root fails as a cycle and does not hang", () => {
    const f = image()
    fs.mkdirSync(path.join(f.app, 'node_modules', 'a', 'node_modules'), { recursive: true })
    fs.symlinkSync(path.join(f.app, 'node_modules'), path.join(f.app, 'node_modules', 'a', 'node_modules', 'loop'), 'junction')
    const r = f.run()
    expect(codes(r)).toContain('SYMLINK_CYCLE')
  })

  it("M3: a truncated manifest fails as malformed, never silently", () => {
    const f = image()
    fs.mkdirSync(path.join(f.app, 'node_modules', 'zz-broken'), { recursive: true })
    fs.writeFileSync(path.join(f.app, 'node_modules', 'zz-broken', 'package.json'), '{"name":"mysql2","versi')
    const r = f.run()
    expect(codes(r)).toContain('MALFORMED_MANIFEST')
  })

  it("a manifest without name and version fails", () => {
    const f = image()
    writeJson(path.join(f.app, 'node_modules', 'zz-noname', 'package.json'), { description: 'x' })
    const r = f.run()
    expect(codes(r)).toContain('NO_NAME_VERSION')
  })

  it("M4a: a forbidden package in a workspace node_modules is found", () => {
    const f = image()
    writePackage(path.join(f.app, 'packages', 'sdk', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
    expect(codes(r)).toContain('DRIFT_NOT_IN_LOCK')
  })

  it("M4b: a forbidden package in a global root is only reported while the global roots are report-only", () => {
    const f = image()
    writePackage(path.join(f.globalRoot, 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(r.ok).toBe(true)
    expect(codes(r, 'REPORT')).toContain('FORBIDDEN_PACKAGE')
    expect(r.findings.some((x: Finding) => x.detail.indexOf('[report-only]') === 0)).toBe(true)
  })

  it("M4b: the same global copy fails once the global roots are strict", () => {
    const f = image()
    writePackage(path.join(f.globalRoot, 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run({ globalMode: 'strict' })
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
    expect(codes(r)).toContain('GLOBAL_PACKAGE_PRESENT')
  })

  it("M5b: a dot-directory is scanned, not skipped", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', '.hidden', 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(codes(r)).toContain('UNEXPECTED_DIR')
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
  })

  it("the generated .prisma directory is scanned for forbidden names but is not compared with the lock", () => {
    const f = image()
    writeJson(path.join(f.app, 'node_modules', '.prisma', 'client', 'package.json'), { name: '.prisma/client', version: '0.0.0' })
    expect(f.run().ok).toBe(true)
    writePackage(path.join(f.app, 'node_modules', '.prisma', 'client', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    expect(codes(f.run())).toContain('FORBIDDEN_PACKAGE')
  })

  ;(canTestPermissions ? it : it.skip)("M5a: an unreadable package directory fails as unreadable and is reported missing", () => {
    const f = image()
    fs.chmodSync(path.join(f.app, 'node_modules', 'pg'), 0o000)
    const r = f.run()
    expect(codes(r)).toContain('UNREADABLE_MANIFEST')
    expect(codes(r)).toContain('MISSING_FROM_IMAGE')
  })

  ;(canTestPermissions ? it : it.skip)("M5c: a forbidden copy under an unreadable directory is not lost silently", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'zz-hidden', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    fs.chmodSync(path.join(f.app, 'node_modules', 'zz-hidden', 'node_modules'), 0o000)
    const r = f.run()
    expect(codes(r)).toContain('UNREADABLE_MANIFEST')
    expect(codes(r)).toContain('UNEXPECTED_DIR')
  })

  // Same properties as M5a / M5c, with the failure injected so they are proven on every platform and as root too.
  it("M5a (injected EACCES): an unreadable manifest fails as unreadable and the package is reported missing", () => {
    const f = image()
    const blocked = path.join(f.app, 'node_modules', 'pg', 'package.json')
    const original = fs.readFileSync
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === blocked) { const error: NodeJS.ErrnoException = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error }
      return original.call(fs, p, ...rest)
    }) as never)
    let r: { findings: Finding[] }
    try { r = f.run() } finally { spy.mockRestore() }
    expect(codes(r)).toContain('UNREADABLE_MANIFEST')
    expect(codes(r)).toContain('MISSING_FROM_IMAGE')
  })

  it("M5c (injected EACCES): a directory that cannot be listed fails as unreadable, never as an empty directory", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'zz-hidden', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const blocked = path.join(f.app, 'node_modules', 'zz-hidden')
    const original = fs.readdirSync
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === blocked) { const error: NodeJS.ErrnoException = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error }
      return original.call(fs, p, ...rest)
    }) as never)
    let r: { findings: Finding[] }
    try { r = f.run() } finally { spy.mockRestore() }
    expect(codes(r)).toContain('UNREADABLE_DIR')
  })

  // No silent exits in the search for node_modules roots (Gatekeeper F1, F2, N1).
  it("MH1: a node_modules under a dot-directory outside node_modules is discovered, not skipped", () => {
    const f = image()
    writePackage(path.join(f.app, '.hidden', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const r = f.run()
    expect(codes(r)).toContain('FORBIDDEN_PACKAGE')
    expect(codes(r)).toContain('DRIFT_NOT_IN_LOCK')
  })

  it("the only directory the discovery does not enter is the registered .git", () => {
    const f = image()
    writePackage(path.join(f.app, '.git', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    expect(f.run().ok).toBe(true)
    expect(f.run({ discoverIgnored: [] }).ok).toBe(false)
  })

  it("MD7: a node_modules deeper than the discovery limit fails as LIMIT_EXCEEDED, never a silent stop", () => {
    const f = image()
    const deep = path.join(f.app, ...Array.from({ length: 14 }, (_, i) => `d${i}`))
    writePackage(path.join(deep, 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    expect(codes(f.run())).toContain('LIMIT_EXCEEDED')
  })

  it("a node_modules at a depth inside the limit but deeper than the old limit of 6 is found", () => {
    const f = image()
    const deep = path.join(f.app, ...Array.from({ length: 8 }, (_, i) => `d${i}`))
    writePackage(path.join(deep, 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    expect(codes(f.run())).toContain('FORBIDDEN_PACKAGE')
  })

  it("a node_modules that is a symlink is a failure and is not followed", () => {
    const f = image()
    const outside = path.join(f.root, 'elsewhere', 'node_modules')
    writePackage(path.join(outside, 'mysql2'), 'mysql2', '3.15.3')
    fs.mkdirSync(path.join(f.app, 'extra'), { recursive: true })
    fs.symlinkSync(outside, path.join(f.app, 'extra', 'node_modules'), 'junction')
    expect(codes(f.run())).toContain('EXTERNAL_SYMLINK')
  })

  it("MW1 (injected EACCES): an unreadable /app/packages is a failure, not an image without workspaces", () => {
    const f = image()
    const blocked = path.join(f.app, 'packages')
    const original = fs.readdirSync
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === blocked) { const error: NodeJS.ErrnoException = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error }
      return original.call(fs, p, ...rest)
    }) as never)
    let r: { findings: Finding[] }
    try { r = f.run() } finally { spy.mockRestore() }
    expect(r.findings.some((x: Finding) => x.sev === 'FAIL' && x.code === 'UNREADABLE_DIR' && x.path === blocked)).toBe(true)
  })

  ;(canTestPermissions ? it : it.skip)("MW1: a real chmod 000 on /app/packages is reported", () => {
    const f = image()
    fs.chmodSync(path.join(f.app, 'packages'), 0o000)
    try { expect(codes(f.run())).toContain('UNREADABLE_DIR') } finally { fs.chmodSync(path.join(f.app, 'packages'), 0o755) }
  })

  it("an unlistable directory met while looking for node_modules roots is a failure (injected EACCES)", () => {
    const f = image()
    fs.mkdirSync(path.join(f.app, 'dist', 'inner'), { recursive: true })
    const blocked = path.join(f.app, 'dist')
    const original = fs.readdirSync
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === blocked) { const error: NodeJS.ErrnoException = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error }
      return original.call(fs, p, ...rest)
    }) as never)
    let r: { findings: Finding[] }
    try { r = f.run() } finally { spy.mockRestore() }
    expect(r.findings.some((x: Finding) => x.sev === 'FAIL' && x.code === 'UNREADABLE_DIR' && x.path === blocked)).toBe(true)
  })

  it("N1 (injected EACCES): a nested node_modules that cannot be inspected is reported, not treated as absent", () => {
    const f = image()
    const blocked = path.join(f.app, 'node_modules', 'a', 'node_modules')
    const original = fs.statSync
    const spy = jest.spyOn(fs, 'statSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === blocked) { const error: NodeJS.ErrnoException = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error }
      return original.call(fs, p, ...rest)
    }) as never)
    let r: { findings: Finding[] }
    try { r = f.run() } finally { spy.mockRestore() }
    expect(r.findings.some((x: Finding) => x.sev === 'FAIL' && x.code === 'UNREADABLE_DIR' && x.path === blocked)).toBe(true)
  })

  it("an image with no /app/packages at all is not an error by itself", () => {
    const f = image()
    fs.rmSync(path.join(f.app, 'packages'), { recursive: true, force: true })
    fs.rmSync(path.join(f.app, 'node_modules', '@x'), { recursive: true, force: true })
    const r = f.run({ workspaces: [] })
    expect(codes(r)).not.toContain('UNREADABLE_DIR')
  })

  it("MD1: an installed version that differs from the lock fails as drift", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', 'pg'), 'pg', '8.9.9')
    expect(codes(f.run())).toContain('DRIFT_VERSION')
  })

  it("MB1: a .bin/prisma entry fails even when the package itself is absent", () => {
    const f = image()
    fs.mkdirSync(path.join(f.app, 'node_modules', '.bin'), { recursive: true })
    fs.writeFileSync(path.join(f.app, 'node_modules', '.bin', 'prisma'), '#!/bin/sh\n')
    expect(codes(f.run())).toContain('FORBIDDEN_BIN')
  })

  it("the .cache directory is the only ignored entry", () => {
    const f = image()
    writePackage(path.join(f.app, 'node_modules', '.cache', 'mysql2'), 'mysql2', '3.15.3')
    expect(f.run().ok).toBe(true)
  })

  it("MR1: an image without @prisma/client-runtime-utils fails as missing and as not resolvable", () => {
    const f = image()
    fs.rmSync(path.join(f.app, 'node_modules', '@prisma', 'client-runtime-utils'), { recursive: true, force: true })
    const r = f.run()
    expect(codes(r)).toContain('MISSING_FROM_IMAGE')
    expect(codes(r)).toContain('REQUIRED_MISSING')
  })

  it("@prisma/client-runtime-utils must also load, not just exist", () => {
    const f = image()
    fs.writeFileSync(path.join(f.app, 'node_modules', '@prisma', 'client-runtime-utils', 'index.js'), 'throw new Error("boom")\n')
    expect(codes(f.run())).toContain('REQUIRED_NOT_LOADABLE')
  })

  it("MP1: removing the optional native runtime of the image platform fails", () => {
    const f = image()
    fs.rmSync(path.join(f.app, 'node_modules', 'bare-runtime-linux-x64'), { recursive: true, force: true })
    const r = f.run()
    expect(codes(r)).toContain('MISSING_FROM_IMAGE')
    expect(codes(r)).toContain('REQUIRED_MISSING')
  })

  it("an optional package of another platform is not expected, and the one of the image platform is (arm64)", () => {
    const arm: Platform = { os: 'linux', cpu: 'arm64', libc: 'glibc' }
    const f = image(arm)
    const r = f.run({ platform: arm })
    expect(failures(r)).toEqual([])
    fs.rmSync(path.join(f.app, 'node_modules', 'bare-runtime-linux-arm64'), { recursive: true, force: true })
    expect(codes(f.run({ platform: arm }))).toContain('MISSING_FROM_IMAGE')
  })

  it("the removed Prisma CLI subtree is not expected, and its presence fails", () => {
    const f = image()
    const s = f.run().summary
    expect(Number(s.expectedCopies) + Number(s.expectedLinks)).toBe(Number(s.foundCopies))
    writePackage(path.join(f.app, 'node_modules', 'prisma'), 'prisma', '7.0.0')
    expect(codes(f.run())).toContain('FORBIDDEN_PACKAGE')
  })

  it("a missing lock is a failure, never a pass", () => {
    const f = image()
    expect(codes(f.run({ lockPath: path.join(f.root, 'nope.json') }))).toContain('LOCK_MISSING')
    expect(codes(f.run({ lockPath: null }))).toContain('LOCK_MISSING')
  })

  it("a corrupt or incompatible lock is a failure", () => {
    const f = image()
    fs.writeFileSync(f.lockPath, '{"lockfileVersion":3,"packages":{')
    expect(codes(f.run())).toContain('LOCK_CORRUPT')
    writeJson(f.lockPath, { lockfileVersion: 1, dependencies: {} })
    expect(codes(f.run())).toContain('LOCK_INCOMPATIBLE')
  })

  it("a lock that is not the one bound to the build fails on provenance", () => {
    const f = image()
    const good = nodeCrypto.createHash('sha256').update(fs.readFileSync(f.lockPath)).digest('hex')
    expect(f.run({ lockSha256: good }).ok).toBe(true)
    expect(codes(f.run({ lockSha256: 'f'.repeat(64) }))).toContain('LOCK_PROVENANCE_MISMATCH')
  })

  it("a scan that hits the entry limit fails instead of returning a partial pass", () => {
    const f = image()
    expect(codes(f.run({ maxEntries: 3 }))).toContain('LIMIT_EXCEEDED')
  })
})

describe("how the verifier is run inside the image (stdin)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawnSync } = require('child_process')
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'image-tree-verify.js'), 'utf8')
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
  const runStdin = (app: string, lockPath: string) => spawnSync(process.execPath, ['-', '--app', app, '--lock', lockPath, '--platform', 'linux/x64/glibc', '--global', 'report-only'], { input: script, encoding: 'utf8' })

  it("prints a verdict and exits 1 on a mutant when the script is piped on stdin (the way CI runs it)", () => {
    const f = buildImage()
    dirs.push(f.root)
    writePackage(path.join(f.app, 'node_modules', 'pg', 'node_modules', 'mysql2'), 'mysql2', '3.15.3')
    const r = runStdin(f.app, f.lockPath)
    expect(r.stdout).toContain('IMAGE TREE VERIFICATION FAIL')
    expect(r.status).toBe(1)
  })

  it("prints a PASS verdict and exits 0 on a clean tree when piped on stdin, never silently", () => {
    const f = buildImage()
    dirs.push(f.root)
    const r = runStdin(f.app, f.lockPath)
    expect(r.stdout).toContain('IMAGE TREE VERIFICATION PASS')
    expect(r.stdout).toContain('GLOBAL-ROOTS: REPORT-ONLY (becomes STRICT after #530)')
    expect(r.status).toBe(0)
  })

  it("the CI step requires the PASS verdict line, not only the exit code", () => {
    const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8')
    expect(ci).toContain("grep -q '^IMAGE TREE VERIFICATION PASS' image-tree-verify.out")
  })

  it("the runtime image checks require the native QVAC runtime of the image platform, not a fixed linux-x64", () => {
    const checks = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'runtime-image-checks.js'), 'utf8')
    const code = checks.split(/\r?\n/).filter((line: string) => !line.trim().startsWith('//')).join(' ')
    expect(code).not.toContain("'bare-runtime-linux-x64'")
    expect(code).toContain('bare-runtime-${process.platform}-${process.arch}')
  })
})

describe("Dockerfile static check (MO1)", () => {
  const good = [
    '# a comment that mentions --omit=optional must not count',
    'FROM node:24 AS pruned',
    'RUN npm prune --omit=dev \\',
    '      --workspace=packages/sails-core \\',
    '      --workspace=packages/sails-p2p-schemas \\',
    '      --workspace=packages/sails-sdk',
    'RUN npm uninstall prisma --no-save --omit=dev --workspace=packages/sails-core --workspace=packages/sails-p2p-schemas --workspace=packages/sails-sdk'
  ].join('\n')

  it("accepts the Dockerfile shape of the production image and ignores comments", () => {
    expect(checkDockerfile(good).ok).toBe(true)
  })

  it("MO1: rejects --omit=optional in an instruction", () => {
    const bad = good.replace('npm prune --omit=dev', 'npm prune --omit=dev --omit=optional')
    const r = checkDockerfile(bad)
    expect(r.ok).toBe(false)
    expect(r.findings.map((x: Finding) => x.code)).toContain('OMIT_OPTIONAL')
  })

  it("MO1: rejects --omit=dev,optional and --no-optional", () => {
    expect(checkDockerfile(good.replace('--omit=dev \\', '--omit=dev,optional \\')).ok).toBe(false)
    expect(checkDockerfile(`${good}\nRUN npm ci --no-optional`).ok).toBe(false)
  })

  it("rejects a workspace list that drifted from the verified one", () => {
    const r = checkDockerfile(good.replace('--workspace=packages/sails-sdk\n', '--workspace=packages/sails-ui\n'))
    expect(r.findings.map((x: Finding) => x.code)).toContain('WORKSPACE_LIST_DRIFT')
  })

  it("the repository Dockerfile itself passes the static check", () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8')
    expect(checkDockerfile(text).findings).toEqual([])
  })
})

describe("global roots stay report-only only until #530 (E6)", () => {
  it("the verifier states the limitation in its output contract", () => {
    expect(GLOBAL_REPORT_LINE).toBe('GLOBAL-ROOTS: REPORT-ONLY (becomes STRICT after #530)')
  })

  it("fails as soon as the image removes the base npm while the CI step is still report-only", () => {
    const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8')
      .split('\n').filter((line: string) => !line.trim().startsWith('#')).join('\n')
    const removesBaseNpm = /rm\s+-rf?[^\n]*\/usr\/local\/lib\/node_modules\/(npm|corepack)/.test(dockerfile)
    const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8')
    const strictInCi = /image-tree-verify\.js[^\n]*--global\s+strict/.test(ci)
    expect(!removesBaseNpm || strictInCi).toBe(true)
  })
})
