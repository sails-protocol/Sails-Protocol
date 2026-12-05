// The Trivy image gate (scripts/trivy-image-gate.js, schema 2, CTO 31 DEP-022-TRIVY-04 D1): a CRITICAL/HIGH finding
// blocks unless one exception matches id, package, version, image, architecture and the exact ImageID, is inside its
// <= 14-day window, and the gate itself sees every declared absent path missing from the image's file listing. When the
// gate cannot decide (broken exceptions file, unreadable report, wrong or missing ImageID, missing listing) it exits 2 in
// BOTH modes.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const gate = require('../scripts/trivy-image-gate.js')
const { validateExceptions, flatten, scanMeta, parseListing, presentPaths, evaluate, main } = gate

type Vuln = { VulnerabilityID: string; PkgName: string; InstalledVersion: string; Severity: string; FixedVersion?: string; Status?: string }
const ID_A = `sha256:${'a'.repeat(64)}`
const ID_B = `sha256:${'b'.repeat(64)}`
const NOW = new Date('2026-12-05T12:00:00Z')
const GK = 'https://github.com/sails-protocol/Sails-Protocol/pull/900#issuecomment-123456'
const report = (os: Vuln[] = [], node: Vuln[] = [], meta: Record<string, unknown> | null = { ImageID: ID_A, ImageConfig: { architecture: 'amd64' }, OS: { Family: 'debian', Name: '12.12' } }) => ({
  SchemaVersion: 2,
  ArtifactName: 'img',
  ...(meta ? { Metadata: meta } : {}),
  Results: [
    { Class: 'os-pkgs', Target: 'debian', Vulnerabilities: os },
    { Class: 'lang-pkgs', Target: 'Node.js', Vulnerabilities: node },
  ],
})
const zlib: Vuln = { VulnerabilityID: 'CVE-2023-45853', PkgName: 'zlib1g', InstalledVersion: '1:1.2.13.dfsg-1', Severity: 'CRITICAL', Status: 'will_not_fix' }
const gzip: Vuln = { VulnerabilityID: 'CVE-2026-41992', PkgName: 'gzip', InstalledVersion: '1.12-1', Severity: 'HIGH' }
const medium: Vuln = { VulnerabilityID: 'CVE-2026-00001', PkgName: 'tar', InstalledVersion: '1.0', Severity: 'MEDIUM' }
const LISTING = ['usr/', 'usr/lib/', 'usr/lib/x86_64-linux-gnu/libz.so.1', 'usr/bin/gzip', 'usr/share/perl/5.36.0/'].join('\n')
const exception = (over: Record<string, unknown> = {}) => ({
  id: 'CVE-2023-45853', package: 'zlib1g', version: '1:1.2.13.dfsg-1', image: 'server', arch: 'amd64', digests: [ID_A],
  evidence: { kind: 'component-absent', detail: 'MiniZip is not built into the Debian zlib1g binary package', inventory: `run 1 artifact x sha256:${'c'.repeat(64)}` },
  absentPaths: ['/usr/lib/**/libminizip*', '/usr/include/minizip/**'],
  owner: 'Aux 03', decision: 'CTO31 DEP-022-TRIVY-04 D1', gkReview: GK, approved: '2026-12-05', expires: '2026-12-19', ...over,
})
const doc = (...exceptions: unknown[]) => ({ schema: 2, exceptions })
const scan = (vulns: Vuln[], over: Record<string, unknown> = {}) => ({
  findings: flatten(report(vulns), 'server', ['CRITICAL', 'HIGH']), imageId: ID_A, arch: 'amd64', listing: parseListing(LISTING), ...over,
})

describe("trivy image gate (schema 2)", () => {
  describe("reading reports and listings", () => {
    it("keeps only the gated severities and tells OS packages from Node packages", () => {
      const f = flatten(report([zlib], [{ ...gzip, PkgName: 'undici' }, medium]), 'server', ['CRITICAL', 'HIGH'])
      expect(f.map((x: { pkg: string }) => x.pkg).sort()).toEqual(['undici', 'zlib1g'])
      expect(f.find((x: { pkg: string }) => x.pkg === 'zlib1g').klass).toBe('os-pkgs')
    })
    it("rejects something that is not a Trivy report", () => {
      expect(() => flatten({ hello: 'world' }, 'server', ['HIGH'])).toThrow(/not a Trivy/)
      expect(() => flatten(null, 'server', ['HIGH'])).toThrow(/not a Trivy/)
    })
    it("reads ImageID and architecture from the report and refuses a report without them", () => {
      expect(scanMeta(report())).toEqual({ imageId: ID_A, arch: 'amd64' })
      expect(() => scanMeta(report([], [], null))).toThrow(/ImageID/)
      expect(() => scanMeta(report([], [], { ImageID: ID_A }))).toThrow(/architecture/)
      expect(() => scanMeta(report([], [], { ImageID: 'sha256:short', ImageConfig: { architecture: 'amd64' } }))).toThrow(/ImageID/)
    })
    it("refuses a vacuous report: no detected OS, or no OS-package result", () => {
      expect(() => scanMeta(report([], [], { ImageID: ID_A, ImageConfig: { architecture: 'amd64' } }))).toThrow(/OS not detected/)
      expect(() => scanMeta({ ...report(), Results: [] })).toThrow(/os-pkgs/)
      expect(() => scanMeta({ SchemaVersion: 2, ArtifactName: 'img', Metadata: report().Metadata })).toThrow(/os-pkgs/)
    })
    it("normalizes a docker export listing and matches absent-path globs", () => {
      const l = parseListing('./\nusr/\nusr/bin/gzip\n./etc/fstab\n')
      expect([...l].sort()).toEqual(['/etc/fstab', '/usr', '/usr/bin/gzip'])
      expect(presentPaths(['/usr/bin/gzip'], l)).toEqual(['/usr/bin/gzip'])
      expect(presentPaths(['/usr/*/gz*'], l)).toEqual(['/usr/bin/gzip'])
      expect(presentPaths(['/usr/**/minizip*', '/bin/*'], l)).toEqual([])
    })
  })

  describe("matching", () => {
    it("without any exception every CRITICAL/HIGH blocks", () => {
      const r = evaluate({ scans: { server: scan([zlib, gzip]) }, exceptionsDoc: doc(), now: NOW })
      expect(r.blocking).toHaveLength(2)
      expect(r.excepted).toHaveLength(0)
    })
    it("a full match whose absent paths are missing excuses exactly that finding", () => {
      const r = evaluate({ scans: { server: scan([zlib, gzip]) }, exceptionsDoc: doc(exception()), now: NOW })
      expect(r.excepted.map((f: { pkg: string }) => f.pkg)).toEqual(['zlib1g'])
      expect(r.blocking.map((f: { pkg: string }) => f.pkg)).toEqual(['gzip'])
      expect(r.unused).toHaveLength(0)
    })
    it("the id matches case-insensitively, package and version only exactly", () => {
      expect(evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception({ id: 'cve-2023-45853' })), now: NOW }).blocking).toHaveLength(0)
      expect(evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception({ version: '1:1.2.13.dfsg-1+deb12u1' })), now: NOW }).blocking).toHaveLength(1)
      expect(evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception({ package: 'zlib1g-dev' })), now: NOW }).blocking).toHaveLength(1)
    })
    it("another image label does not match", () => {
      const r = evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception({ image: 'migrate' })), now: NOW })
      expect(r.blocking).toHaveLength(1)
    })
    it("DIGEST MISMATCH: an entry for another ImageID blocks and is reported", () => {
      const r = evaluate({ scans: { server: scan([zlib], { imageId: ID_B }) }, exceptionsDoc: doc(exception()), now: NOW })
      expect(r.blocking).toHaveLength(1)
      expect(r.scopeMismatches).toHaveLength(1)
      expect(r.scopeMismatches[0].imageId).toBe(ID_B)
    })
    it("ARCH MISMATCH: an entry for amd64 does not excuse the arm64 image", () => {
      const r = evaluate({ scans: { server: scan([zlib], { arch: 'arm64' }) }, exceptionsDoc: doc(exception()), now: NOW })
      expect(r.blocking).toHaveLength(1)
      expect(r.scopeMismatches).toHaveLength(1)
    })
    it("absence is enforced: if a declared absent path is in the image the finding blocks", () => {
      const r = evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception({ absentPaths: ['/usr/lib/**/libz.so*'] })), now: NOW })
      expect(r.blocking).toHaveLength(1)
      expect(r.absenceViolations[0].present).toEqual(['/usr/lib/x86_64-linux-gnu/libz.so.1'])
    })
    it("an exception is live until its expiry date starts (UTC) and blocks from then on", () => {
      const live = evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception()), now: new Date('2026-12-18T23:59:59Z') })
      expect(live.blocking).toHaveLength(0)
      const expired = evaluate({ scans: { server: scan([zlib]) }, exceptionsDoc: doc(exception()), now: new Date('2026-12-19T00:00:00Z') })
      expect(expired.blocking).toHaveLength(1)
      expect(expired.expiredMatches).toHaveLength(1)
    })
    it("lists unused exceptions so they get removed", () => {
      const r = evaluate({ scans: { server: scan([gzip]) }, exceptionsDoc: doc(exception()), now: NOW })
      expect(r.unused).toHaveLength(1)
    })
  })

  describe("validating the exceptions file", () => {
    it("accepts a complete entry and a GHSA id", () => {
      expect(validateExceptions(doc(exception()), NOW).errors).toEqual([])
      expect(validateExceptions(doc(exception({ id: 'GHSA-mrhx-c7xc-m3w5' })), NOW).errors).toEqual([])
    })
    it("rejects schema 1 and a missing list", () => {
      expect(validateExceptions({ schema: 1, exceptions: [] }, NOW).errors[0]).toMatch(/schema/)
      expect(validateExceptions({ nope: true }, NOW).errors[0]).toMatch(/schema/)
    })
    it("rejects every missing or malformed field instead of ignoring the entry", () => {
      const bad = [
        exception({ id: 'not-an-id' }), exception({ package: '' }), exception({ version: undefined }), exception({ image: '*' }),
        exception({ arch: 'any' }), exception({ digests: [] }), exception({ digests: ['sha256:*'] }), exception({ evidence: undefined }),
        exception({ evidence: { kind: 'not-used', detail: 'we never call this binary at all', inventory: `sha256:${'c'.repeat(64)}` } }),
        exception({ evidence: { kind: 'component-absent', detail: 'short', inventory: `sha256:${'c'.repeat(64)}` } }),
        exception({ evidence: { kind: 'component-absent', detail: 'MiniZip is not built into zlib1g', inventory: 'run 1' } }),
        exception({ absentPaths: [] }), exception({ absentPaths: ['relative/path'] }), exception({ absentPaths: ['/**'] }), exception({ absentPaths: ['/'] }),
        exception({ owner: '' }), exception({ decision: '' }), exception({ gkReview: 'GK-1 said ok' }),
        exception({ gkReview: 'https://github.com/other/repo/pull/1#issuecomment-1' }), exception({ approved: '2026-13-01' }),
      ]
      const { exceptions, errors } = validateExceptions(doc(...bad), NOW)
      expect(exceptions).toHaveLength(0)
      expect(errors).toHaveLength(bad.length)
    })
    it("rejects a validity over 14 days, an approval in the future and expires before approved", () => {
      expect(validateExceptions(doc(exception({ approved: '2026-12-05', expires: '2026-12-20' })), NOW).errors[0]).toMatch(/14 days/)
      expect(validateExceptions(doc(exception({ approved: '2026-12-05', expires: '2026-12-19' })), NOW).errors).toEqual([])
      expect(validateExceptions(doc(exception({ approved: '2026-12-06', expires: '2026-12-10' })), NOW).errors[0]).toMatch(/future/)
      expect(validateExceptions(doc(exception({ approved: '2026-12-05', expires: '2026-12-05' })), NOW).errors[0]).toMatch(/after approved/)
    })
    it("rejects a duplicate entry (same id, package, version, image and arch)", () => {
      const { errors } = validateExceptions(doc(exception(), exception({ id: 'cve-2023-45853', digests: [ID_B] })), NOW)
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatch(/duplicate/)
    })
  })

  describe("main (exit codes and verdict line)", () => {
    let dir: string
    const write = (name: string, body: unknown) => { const p = join(dir, name); writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body)); return p }
    const migrateArgs = () => ['--scan', `migrate=${write('m.json', report())}`, '--image-id', `migrate=${ID_A}`, '--listing', `migrate=${write('files-m.txt', LISTING)}`]
    const scanArgs = (file: string, id = ID_A, listing = true) => ['--scan', `server=${file}`, '--image-id', `server=${id}`, ...(listing ? ['--listing', `server=${write('files.txt', LISTING)}`] : []), ...migrateArgs()]
    const run = (extra: string[], config = 'gate-observe.json', exceptions = 'none.json', now = NOW) =>
      main(['--config', join(dir, config), '--scanner', join(dir, 'scanner.json'), '--exceptions', join(dir, exceptions), '--out', join(dir, 'out'), ...extra], {}, now)
    let log: jest.SpyInstance, err: jest.SpyInstance
    const verdictLine = () => log.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('TRIVY-GATE-VERDICT')).pop()
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'trivy-gate-'))
      write('gate-observe.json', { mode: 'observe', severities: ['CRITICAL', 'HIGH'] })
      write('gate-enforce.json', { mode: 'enforce', severities: ['CRITICAL', 'HIGH'] })
      write('scanner.json', { image: 'aquasec/trivy', version: '0.76.1', digest: 'sha256:abc' })
      write('none.json', doc())
      log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      err = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    })
    afterEach(() => { log.mockRestore(); err.mockRestore(); rmSync(dir, { recursive: true, force: true }) })

    it("observe: findings exit 0, the report says it WOULD FAIL and the verdict line says FAIL", () => {
      expect(run(scanArgs(write('s.json', report([zlib]))))).toBe(0)
      expect(readFileSync(join(dir, 'out', 'trivy-gate-report.md'), 'utf8')).toMatch(/OBSERVE MODE — THIS WOULD FAIL/)
      expect(verdictLine()).toBe('TRIVY-GATE-VERDICT: FAIL (mode observe, exit 0)')
    })
    it("enforce: findings exit 1; a clean scan exits 0 with PASS", () => {
      expect(run(scanArgs(write('s.json', report([zlib]))), 'gate-enforce.json')).toBe(1)
      expect(run(scanArgs(write('clean.json', report())), 'gate-enforce.json')).toBe(0)
      expect(verdictLine()).toBe('TRIVY-GATE-VERDICT: PASS (mode enforce, exit 0)')
    })
    it("enforce with a complete exception passes and the report shows owner, decision and GK-1 review", () => {
      write('with.json', doc(exception()))
      expect(run(scanArgs(write('s.json', report([zlib]))), 'gate-enforce.json', 'with.json')).toBe(0)
      const md = readFileSync(join(dir, 'out', 'trivy-gate-report.md'), 'utf8')
      expect(md).toMatch(/CVE-2023-45853[^\n]*Aux 03[^\n]*CTO31 DEP-022-TRIVY-04 D1[^\n]*issuecomment-123456/)
    })
    it("the summary records the artifact (ImageID, arch, listing sha256) and candidate entries that are not applied", () => {
      run(scanArgs(write('s.json', report([gzip]))), 'gate-enforce.json')
      const summary = JSON.parse(readFileSync(join(dir, 'out', 'trivy-gate-summary.json'), 'utf8'))
      expect(summary.artifacts.server.imageId).toBe(ID_A)
      expect(summary.artifacts.server.listingSha256).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(summary.candidateEntries[0]).toMatchObject({ id: 'CVE-2026-41992', package: 'gzip', digests: [ID_A], gkReview: 'TODO' })
      expect(summary.blocking).toHaveLength(1)
    })
    it("the gate cannot decide => exit 2 in BOTH modes: unreadable, no ImageID, wrong ImageID, no listing, broken exceptions", () => {
      write('bad.json', doc(exception({ image: '*' })))
      const cases: [string[], string][] = [
        [scanArgs(write('broken.json', 'not json')), 'none.json'],
        [scanArgs(write('nometa.json', report([], [], null))), 'none.json'],
        [scanArgs(write('s.json', report()), ID_B), 'none.json'],
        [scanArgs(write('s2.json', report()), ID_A, false), 'none.json'],
        [['--scan', `server=${write('s3.json', report())}`, '--listing', `server=${write('f.txt', LISTING)}`, ...migrateArgs()], 'none.json'],
        [scanArgs(write('vac.json', { ...report(), Results: [] })), 'none.json'],
        [scanArgs(write('noos.json', report([], [], { ImageID: ID_A, ImageConfig: { architecture: 'amd64' } }))), 'none.json'],
        [scanArgs(write('s4.json', report())), 'bad.json'],
      ]
      for (const [args, exceptions] of cases) {
        expect(run(args, 'gate-observe.json', exceptions)).toBe(2)
        expect(verdictLine()).toBe('TRIVY-GATE-VERDICT: ERROR (mode observe, exit 2)')
        expect(run(args, 'gate-enforce.json', exceptions)).toBe(2)
      }
    })
    it("a partial scan exits 2 in BOTH modes: server only, migrate only, or an ImageID/listing for an image without a scan", () => {
      const server = ['--scan', `server=${write('s.json', report())}`, '--image-id', `server=${ID_A}`, '--listing', `server=${write('files.txt', LISTING)}`]
      const cases: string[][] = [server, migrateArgs(), [...server, '--image-id', `migrate=${ID_A}`, '--listing', `migrate=${write('fm.txt', LISTING)}`]]
      for (const args of cases) {
        expect(run(args, 'gate-observe.json')).toBe(2)
        expect(verdictLine()).toBe('TRIVY-GATE-VERDICT: ERROR (mode observe, exit 2)')
        expect(run(args, 'gate-enforce.json')).toBe(2)
      }
      expect(run([...server, ...migrateArgs()], 'gate-enforce.json')).toBe(0)
    })
    it("the mode comes only from the reviewed config: --mode and unknown flags are refused", () => {
      const args = scanArgs(write('s.json', report([zlib])))
      expect(() => run([...args, '--mode', 'observe'], 'gate-enforce.json')).toThrow(/unexpected argument --mode/)
      expect(() => run([...args, '--whatever', 'x'])).toThrow(/unexpected argument/)
      expect(run(args, 'gate-enforce.json')).toBe(1)
    })
    it("an exception that expires makes enforce fail once its date is reached", () => {
      write('with.json', doc(exception()))
      const args = scanArgs(write('s.json', report([zlib])))
      expect(run(args, 'gate-enforce.json', 'with.json', new Date('2026-12-18T12:00:00Z'))).toBe(0)
      expect(run(args, 'gate-enforce.json', 'with.json', new Date('2026-12-19T00:00:00Z'))).toBe(1)
    })
  })

  it("the committed configuration is valid and registers NO exception", () => {
    const exceptions = JSON.parse(readFileSync(join(__dirname, '..', 'security', 'trivy-exceptions.json'), 'utf8'))
    expect(validateExceptions(exceptions, NOW).errors).toEqual([])
    expect(exceptions.exceptions).toEqual([])
    const scanner = JSON.parse(readFileSync(join(__dirname, '..', 'security', 'trivy-scanner.json'), 'utf8'))
    expect(scanner.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const config = JSON.parse(readFileSync(join(__dirname, '..', 'security', 'trivy-gate.json'), 'utf8'))
    expect(['observe', 'enforce']).toContain(config.mode)
    expect(gate.MAX_VALIDITY_DAYS).toBe(14)
  })
})
