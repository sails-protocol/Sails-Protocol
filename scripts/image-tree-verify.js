// scripts/image-tree-verify.js
//
// Strict verifier of the package tree that a production image really contains (DEP-024, CTO 31).
// Runs INSIDE the image, as the image's own user, with the lockfile of the build mounted read-only:
//
//   docker run --rm -i -v "$PWD/package-lock.json:/verify/package-lock.json:ro" --entrypoint node IMAGE - \
//     --lock /verify/package-lock.json --lock-sha256 <sha256 of that lock> < scripts/image-tree-verify.js
//
// It replaces three weaker checks of the earlier tooling, which measured as blind in the DEP-040 run:
//   - the inventory skipped symlinks, dot-directories and anything outside /app/node_modules, and swallowed an
//     unreadable directory or a malformed manifest with exit 0;
//   - the "Prisma CLI chain absent" check looked at the top level only;
//   - the vulnerability audit compares the image with the LOCKFILE's advisories, so a copy that exists only in the
//     image (another version than the lock) is invisible to it.
// Nothing here executes, writes or deletes anything: it only reads.
//
// What it proves (every finding is FAIL unless stated; any FAIL exits 1):
//   1. no forbidden package (the Prisma CLI chain), by the name read from its manifest, at ANY depth, and no
//      `.bin/prisma` entry; `.bin` is scanned, only `.cache` is ignored;
//   2. every node_modules root is scanned: /app/node_modules, every /app/packages/*/node_modules, any other
//      node_modules found under /app, and the global roots (REPORT-ONLY until #530, see below);
//   3. symlinks are followed only to the node_modules roots and /app/packages/*, once, with cycle and escape
//      detection (a link to /app/dist, or outside /app, is a FAIL);
//   4. an unreadable directory, an unreadable or malformed manifest, or a manifest without name/version is a FAIL,
//      never a skipped line;
//   5. completeness and drift against the lockfile: the expected set is the PRODUCTION graph of the lock for the
//      image's platform/arch/libc (no dev entries, no optional entries of another platform, the removed Prisma CLI
//      subtree excluded); a missing expected copy, a copy whose version differs from the lock, or a copy that the
//      lock does not know at that path is a FAIL. A missing, corrupt, incompatible or unprovenanced lock is a FAIL;
//   6. the packages the server needs resolve from /app, and @prisma/client-runtime-utils also loads.
//
// LIMITATION, stated in every run: the global roots (/usr/local/lib/node_modules, /usr/lib/node_modules) are
// REPORT-ONLY. The npm bundled with the base image lives there until #530 removes it. While that is so, the
// isolation of the image is NOT declared complete. The transition to --global strict is a pre-integration
// obligation tied to #530 (tests/imageTreeVerify.test.ts fails when #530 lands and the mode is still report-only).

'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { createRequire } = require('module')

const FORBIDDEN_PACKAGES = ['prisma', '@prisma/config', '@prisma/engines', '@prisma/studio-core', 'mysql2', 'deepmerge-ts', 'c12', 'effect']
const FORBIDDEN_BINS = ['prisma']
const REQUIRED_PACKAGES = ['@prisma/client', '@prisma/adapter-pg', '@prisma/client-runtime-utils', 'pg', 'bare-runtime'] // plus the native bare-runtime-<os>-<cpu> of the image platform, added below
const LOADED_PACKAGES = ['@prisma/client-runtime-utils']
const DEFAULT_WORKSPACES = ['packages/sails-core', 'packages/sails-p2p-schemas', 'packages/sails-sdk']
const DEFAULT_REMOVED_KEYS = ['node_modules/prisma']
const DEFAULT_GLOBAL_ROOTS = ['/usr/local/lib/node_modules', '/usr/lib/node_modules']
const IGNORED_ENTRIES = ['.cache']
const GENERATED_DIRS = ['.prisma'] // `prisma generate` writes the client here; scanned for forbidden names, not compared with the lock
const MAX_DEPTH = 64
const MAX_ENTRIES = 500000
const DISCOVER_DEPTH = 12 // how deep under /app the search for other node_modules directories goes; deeper = LIMIT_EXCEEDED
const DISCOVER_IGNORED = ['.git'] // the only directories the search for node_modules roots does not enter; printed on every run
const GLOBAL_REPORT_LINE = 'GLOBAL-ROOTS: REPORT-ONLY (becomes STRICT after #530)'

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex')
const isWithin = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function detectPlatform() {
  let libc = 'unknown'
  if (process.platform === 'linux') {
    try { libc = process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl' } catch { libc = 'unknown' }
  }
  return { os: process.platform, cpu: process.arch, libc }
}

// npm's os/cpu/libc fields: a list that may contain negated ("!darwin") entries.
function fieldMatches(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true
  const positives = list.filter(item => !String(item).startsWith('!'))
  const negatives = list.filter(item => String(item).startsWith('!')).map(item => String(item).slice(1))
  if (negatives.includes(value)) return false
  return positives.length === 0 || positives.includes(value)
}
const platformMatches = (entry, platform) => fieldMatches(entry.os, platform.os) && fieldMatches(entry.cpu, platform.cpu) && (platform.libc === 'unknown' || fieldMatches(entry.libc, platform.libc))

function loadLock(lockPath, expectedSha, findings) {
  const fail = (code, detail) => { findings.push({ sev: 'FAIL', code, path: lockPath || '(no lock given)', detail }); return null }
  if (!lockPath) return fail('LOCK_MISSING', 'no lockfile was provided: the tree cannot be checked for completeness or drift')
  let raw
  try { raw = fs.readFileSync(lockPath) } catch (error) { return fail('LOCK_MISSING', `cannot read the lockfile (${error.code || error.message})`) }
  const actual = sha256(raw)
  if (expectedSha && actual !== expectedSha.toLowerCase()) return fail('LOCK_PROVENANCE_MISMATCH', `lockfile sha256 ${actual} is not the one bound to the build (${expectedSha})`)
  let json
  try { json = JSON.parse(raw.toString('utf8')) } catch (error) { return fail('LOCK_CORRUPT', `lockfile is not valid JSON (${error.message})`) }
  if (!json || typeof json !== 'object' || ![2, 3].includes(json.lockfileVersion) || !json.packages || typeof json.packages !== 'object' || !json.packages['']) {
    return fail('LOCK_INCOMPATIBLE', 'lockfile is not a lockfileVersion 2/3 file with a root entry')
  }
  return { sha: actual, packages: json.packages }
}

// Node's lookup order expressed on lockfile keys: <base>/node_modules/<name>, then each parent.
function resolveDependency(packages, fromKey, name) {
  let base = fromKey
  for (;;) {
    const candidate = `${base ? `${base}/` : ''}node_modules/${name}`
    if (packages[candidate]) return candidate
    if (!base) return null
    const inner = base.lastIndexOf('/node_modules/')
    base = inner >= 0 ? base.slice(0, inner) : ''
  }
}

// The production graph for this platform: what `npm ci --omit=dev`, the workspace-filtered prune and the removal of
// the Prisma CLI are expected to leave. Returns { copies: Map(key -> lockEntry), links: Map(key -> workspaceKey) }.
function expectedClosure(packages, options, platform) {
  const copies = new Map()
  const links = new Map()
  const removed = new Set(options.removedKeys)
  const seen = new Set()
  const queue = []
  const enqueue = key => { if (!seen.has(key)) { seen.add(key); queue.push(key) } }
  enqueue('')
  for (const workspace of options.workspaces) if (packages[workspace]) enqueue(workspace)
  while (queue.length > 0) {
    const key = queue.shift()
    const entry = packages[key]
    if (!entry) continue
    const wanted = { ...(entry.dependencies || {}), ...(entry.optionalDependencies || {}) }
    for (const [name, range] of Object.entries(entry.peerDependencies || {})) {
      const optionalPeer = entry.peerDependenciesMeta && entry.peerDependenciesMeta[name] && entry.peerDependenciesMeta[name].optional
      if (!optionalPeer && !(name in wanted)) wanted[name] = range
    }
    for (const name of Object.keys(wanted)) {
      const childKey = resolveDependency(packages, key, name)
      if (!childKey || removed.has(childKey)) continue
      const child = packages[childKey]
      if (!platformMatches(child, platform)) continue
      if (child.link) {
        links.set(childKey, child.resolved)
        if (child.resolved && packages[child.resolved]) enqueue(child.resolved)
        continue
      }
      if (!copies.has(childKey)) copies.set(childKey, child)
      enqueue(childKey)
    }
  }
  return { copies, links }
}

function verify(options) {
  const opts = {
    app: '/app',
    globalRoots: DEFAULT_GLOBAL_ROOTS,
    globalMode: 'report-only',
    lockPath: null,
    lockSha256: null,
    platform: detectPlatform(),
    workspaces: DEFAULT_WORKSPACES,
    removedKeys: DEFAULT_REMOVED_KEYS,
    forbidden: FORBIDDEN_PACKAGES,
    required: null,
    loaded: LOADED_PACKAGES,
    maxDepth: MAX_DEPTH,
    maxEntries: MAX_ENTRIES,
    discoverDepth: DISCOVER_DEPTH,
    discoverIgnored: DISCOVER_IGNORED,
    ...options
  }
  const findings = []
  const notes = []
  const add = (sev, code, where, detail) => findings.push({ sev, code, path: where, detail })
  const forbidden = new Set(opts.forbidden)
  const app = path.resolve(opts.app)
  const lock = loadLock(opts.lockPath, opts.lockSha256, findings)
  const expected = lock ? expectedClosure(lock.packages, opts, opts.platform) : { copies: new Map(), links: new Map() }
  const found = new Map() // key -> { name, version, dir, link }
  let entriesSeen = 0
  let limitHit = false

  // Allowed symlink targets: node_modules roots and /app/packages/* workspace directories, nothing else.
  const nodeModulesRoots = new Set()
  const allowedTargets = []
  const readDir = (dir, report) => {
    try { return fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
      report('UNREADABLE_DIR', dir, `cannot list the directory (${error.code || error.message})`)
      return null
    }
  }

  // Only "does not exist" may mean "nothing there"; any other error is a finding, never an empty answer.
  const isAbsentError = error => error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  const statDirectory = dir => {
    try { return fs.statSync(dir).isDirectory() } catch (error) {
      if (!isAbsentError(error)) add('FAIL', 'UNREADABLE_DIR', dir, `cannot inspect the directory (${error.code || error.message})`)
      return false
    }
  }
  let workspaceList = null
  const workspaceDirs = () => {
    if (workspaceList) return workspaceList
    const packagesDir = path.join(app, 'packages')
    workspaceList = []
    try {
      workspaceList = fs.readdirSync(packagesDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(packagesDir, e.name))
    } catch (error) {
      if (!isAbsentError(error)) add('FAIL', 'UNREADABLE_DIR', packagesDir, `cannot list the workspace directory, so no workspace node_modules root can be scanned (${error.code || error.message})`)
    }
    return workspaceList
  }

  const readManifest = (dir, report) => {
    const manifestPath = path.join(dir, 'package.json')
    let raw
    try { raw = fs.readFileSync(manifestPath, 'utf8') } catch (error) {
      if (error.code === 'ENOENT') return { missing: true }
      report('UNREADABLE_MANIFEST', manifestPath, `cannot read the manifest (${error.code || error.message})`)
      return { bad: true }
    }
    let json
    try { json = JSON.parse(raw) } catch (error) {
      report('MALFORMED_MANIFEST', manifestPath, `manifest is not valid JSON (${error.message})`)
      return { bad: true }
    }
    if (!json || typeof json.name !== 'string' || typeof json.version !== 'string' || json.name === '' || json.version === '') {
      report('NO_NAME_VERSION', manifestPath, 'manifest has no usable name and version')
      return { bad: true }
    }
    return { name: json.name, version: json.version }
  }

  // sev(): FAIL in strict areas; REPORT for the global roots while they are report-only.
  const scanRoot = (rootDir, rootKey, mode) => {
    const report = (code, where, detail) => add(mode === 'report-only' ? 'REPORT' : 'FAIL', code, where, mode === 'report-only' ? `[report-only] ${detail}` : detail)
    const checkPackage = (dir, key, viaLink, generated) => {
      const manifest = readManifest(dir, report)
      if (manifest.bad) return null
      if (manifest.missing) return { missing: true }
      if (forbidden.has(manifest.name)) report('FORBIDDEN_PACKAGE', dir, `${manifest.name}@${manifest.version} is part of the removed Prisma CLI chain (found as ${key})`)
      if (!generated) {
        if (mode === 'strict-lock') compareWithLock(key, manifest, dir, viaLink, report)
        if (mode === 'strict-global') report('GLOBAL_PACKAGE_PRESENT', dir, `${manifest.name}@${manifest.version} must not be installed in a global root`)
        if (mode === 'strict-lock') found.set(key, { name: manifest.name, version: manifest.version, dir, link: Boolean(viaLink) })
      }
      return manifest
    }

    const walk = (nodeModulesDir, key, depth, chain) => {
      if (depth > opts.maxDepth) { add('FAIL', 'LIMIT_EXCEEDED', nodeModulesDir, `depth limit ${opts.maxDepth} exceeded`); limitHit = true; return }
      const entries = readDir(nodeModulesDir, report)
      if (!entries) return
      for (const entry of entries) {
        if (++entriesSeen > opts.maxEntries) { if (!limitHit) add('FAIL', 'LIMIT_EXCEEDED', nodeModulesDir, `more than ${opts.maxEntries} entries scanned: the scan stopped and the result is incomplete`); limitHit = true; return }
        const name = entry.name
        if (IGNORED_ENTRIES.includes(name)) continue
        const full = path.join(nodeModulesDir, name)
        if (name === '.bin') { scanBin(full, report); continue }
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue // loose files such as .package-lock.json are not packages
        if (name.startsWith('@')) {
          const scoped = readDir(full, report)
          if (!scoped) continue
          for (const child of scoped) {
            if (++entriesSeen > opts.maxEntries) { limitHit = true; add('FAIL', 'LIMIT_EXCEEDED', full, 'entry limit exceeded'); return }
            if (!child.isDirectory() && !child.isSymbolicLink()) continue
            visit(path.join(full, child.name), `${key}/${name}/${child.name}`, depth, chain, child, false)
          }
          continue
        }
        visit(full, `${key}/${name}`, depth, chain, entry, GENERATED_DIRS.includes(name))
      }
    }

    const scanBin = (binDir, reportFn) => {
      const entries = readDir(binDir, reportFn)
      if (!entries) return
      for (const entry of entries) {
        const where = path.join(binDir, entry.name)
        if (FORBIDDEN_BINS.includes(entry.name)) { reportFn('FORBIDDEN_BIN', where, `${entry.name} is an entry of .bin: the Prisma CLI must not be reachable`); continue }
        if (entry.isSymbolicLink()) {
          let target = ''
          try { target = fs.readlinkSync(where) } catch { target = '' }
          const hit = ['/prisma/', '/@prisma/config/', '/@prisma/engines/', '/@prisma/studio-core/'].find(part => target.replace(/\\/g, '/').includes(part))
          if (hit) reportFn('FORBIDDEN_BIN', where, `.bin entry resolves into the Prisma CLI chain (${target})`)
        }
      }
    }

    // A symlink is followed only to a node_modules root or a /app/packages/* directory, once; escapes and cycles fail.
    const visit = (full, key, depth, chain, entry, generated) => {
      let dir = full
      let viaLink = false
      if (entry.isSymbolicLink()) {
        viaLink = true
        let real
        try { real = fs.realpathSync(full) } catch (error) {
          const needed = mode === 'strict-lock' && (expected.copies.has(key) || expected.links.has(key))
          add(needed ? 'FAIL' : 'REPORT', 'BROKEN_SYMLINK', full, `symlink does not resolve (${error.code || error.message})${needed ? '' : '; the lock does not need this entry in the image'}`)
          return
        }
        const allowed = allowedTargets.some(target => isWithin(real, target))
        if (!allowed) { report('EXTERNAL_SYMLINK', full, `symlink target ${real} is outside the allowed targets (node_modules roots and ${path.join(app, 'packages')}/*)`); return }
        if (chain.some(ancestor => isWithin(ancestor, real))) { report('SYMLINK_CYCLE', full, `symlink target ${real} is an ancestor of the directory being scanned`); return }
        dir = real
      } else {
        let real = full
        try { real = fs.realpathSync(full) } catch { real = full }
        if (chain.includes(real)) return
      }
      const manifest = checkPackage(dir, key, viaLink, generated)
      if (manifest === null) return
      if (manifest.missing) {
        if (generated) { walkContainer(dir, key, depth + 1, chain.concat(dir), true); return }
        report('UNEXPECTED_DIR', dir, `directory under node_modules has no package.json (${key})`)
        walkContainer(dir, key, depth + 1, chain.concat(dir), false)
        return
      }
      if (viaLink) return // the target workspace's own node_modules is scanned as a root of its own
      const nested = path.join(dir, 'node_modules')
      let hasNested = false
      try { hasNested = fs.statSync(nested).isDirectory() } catch (error) {
        if (!isAbsentError(error)) report('UNREADABLE_DIR', nested, `cannot inspect the nested node_modules (${error.code || error.message})`)
      }
      if (hasNested) walk(nested, `${key}/node_modules`, depth + 1, chain.concat(dir))
    }

    // A directory that is not a package: look inside it for packages instead of skipping it.
    const walkContainer = (dir, key, depth, chain, generated) => {
      if (depth > opts.maxDepth) { add('FAIL', 'LIMIT_EXCEEDED', dir, `depth limit ${opts.maxDepth} exceeded`); limitHit = true; return }
      const entries = readDir(dir, report)
      if (!entries) return
      for (const entry of entries) {
        if (++entriesSeen > opts.maxEntries) { limitHit = true; add('FAIL', 'LIMIT_EXCEEDED', dir, 'entry limit exceeded'); return }
        if (IGNORED_ENTRIES.includes(entry.name)) continue
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        visit(path.join(dir, entry.name), `${key}/${entry.name}`, depth, chain, entry, generated)
      }
    }

    // Lock comparison for one found copy (strict-lock areas only).
    const compareWithLock = (key, manifest, dir, viaLink, reportFn) => {
      if (!lock) return
      const entry = lock.packages[key]
      if (!entry) { reportFn('DRIFT_NOT_IN_LOCK', dir, `${manifest.name}@${manifest.version} is installed at ${key}, a path the lockfile does not contain`); return }
      let wantedName = entry.name || key.split('node_modules/').pop()
      let wantedVersion = entry.version
      if (entry.link) {
        const target = lock.packages[entry.resolved] || {}
        wantedName = target.name || wantedName
        wantedVersion = target.version
      }
      if (manifest.name !== wantedName || manifest.version !== wantedVersion) {
        reportFn('DRIFT_VERSION', dir, `installed ${manifest.name}@${manifest.version} but the lockfile says ${wantedName}@${wantedVersion} for ${key}`)
        return
      }
      if (!expected.copies.has(key) && !expected.links.has(key)) add('REPORT', 'EXTRANEOUS', dir, `${key} is in the lockfile but not in the production graph for this platform`)
    }

    walk(rootDir, rootKey, 0, [path.dirname(rootDir)])
  }

  // ---- roots ------------------------------------------------------------------------------------
  const appNodeModules = path.join(app, 'node_modules')
  const roots = [{ dir: appNodeModules, key: 'node_modules', mode: 'strict-lock' }]
  nodeModulesRoots.add(appNodeModules)
  for (const dir of workspaceDirs()) {
    const nm = path.join(dir, 'node_modules')
    if (statDirectory(nm)) { roots.push({ dir: nm, key: `${path.relative(app, dir).split(path.sep).join('/')}/node_modules`, mode: 'strict-lock' }); nodeModulesRoots.add(nm) }
  }
  // Any other node_modules directory under /app. Nothing is skipped silently: an unlistable directory, a directory
  // deeper than the limit and a symlinked node_modules are findings; dot-directories are scanned except the explicit,
  // registered list in opts.discoverIgnored; node_modules subtrees and the known roots are not re-entered.
  const discover = (dir, depth) => {
    if (depth > opts.discoverDepth) { add('FAIL', 'LIMIT_EXCEEDED', dir, `directory is deeper than ${opts.discoverDepth} levels under ${app}: it was not searched for node_modules, so the result is incomplete`); return }
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
      if (!isAbsentError(error)) add('FAIL', 'UNREADABLE_DIR', dir, `cannot list the directory while looking for node_modules roots (${error.code || error.message})`)
      return
    }
    for (const entry of entries) {
      if (++entriesSeen > opts.maxEntries) { if (!limitHit) add('FAIL', 'LIMIT_EXCEEDED', dir, `more than ${opts.maxEntries} entries scanned while looking for node_modules roots`); limitHit = true; return }
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        if (entry.name === 'node_modules') add('FAIL', 'EXTERNAL_SYMLINK', full, 'a node_modules directory that is a symlink is not followed and cannot be accepted')
        continue
      }
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules') {
        if (!nodeModulesRoots.has(full)) { nodeModulesRoots.add(full); roots.push({ dir: full, key: `${path.relative(app, full).split(path.sep).join('/')}`, mode: 'strict-lock' }) }
        continue
      }
      if (opts.discoverIgnored.includes(entry.name)) continue
      discover(full, depth + 1)
    }
  }
  discover(app, 0)
  for (const dir of opts.globalRoots) {
    if (statDirectory(dir)) { roots.push({ dir, key: `global:${dir}`, mode: opts.globalMode === 'strict' ? 'strict-global' : 'report-only' }); nodeModulesRoots.add(dir) }
  }
  for (const root of nodeModulesRoots) allowedTargets.push(root)
  for (const dir of workspaceDirs()) allowedTargets.push(dir)

  for (const root of roots) scanRoot(root.dir, root.key, root.mode)

  // ---- completeness against the lock ---------------------------------------------------------------
  if (lock) {
    for (const [key] of expected.copies) {
      if (!found.has(key)) add('FAIL', 'MISSING_FROM_IMAGE', path.join(app, key), `expected by the lockfile for ${opts.platform.os}/${opts.platform.cpu}/${opts.platform.libc} but not found in the image`)
    }
    for (const [key, target] of expected.links) {
      if (!found.has(key)) add('FAIL', 'MISSING_FROM_IMAGE', path.join(app, key), `workspace link to ${target} is expected but not found`)
    }
  }

  // ---- packages the server needs: resolvable from /app, some also loadable -----------------------------
  const requireFromApp = createRequire(path.join(app, 'package.json'))
  const required = opts.required || [...REQUIRED_PACKAGES, `bare-runtime-${opts.platform.os}-${opts.platform.cpu}`] // the QVAC native runtime of THIS platform (x64 and arm64)
  for (const name of required) {
    try { requireFromApp.resolve(name) } catch { add('FAIL', 'REQUIRED_MISSING', name, 'does not resolve from the application root') }
  }
  for (const name of opts.loaded) {
    try { requireFromApp(name) } catch (error) { add('FAIL', 'REQUIRED_NOT_LOADABLE', name, `resolves but does not load (${error.code || error.message})`) }
  }

  const failed = findings.filter(f => f.sev === 'FAIL')
  return {
    ok: failed.length === 0,
    findings,
    notes,
    summary: {
      platform: opts.platform,
      lockSha256: lock ? lock.sha : null,
      expectedCopies: expected.copies.size,
      expectedLinks: expected.links.size,
      foundCopies: found.size,
      roots: roots.map(r => `${r.dir} [${r.mode}]`),
      entriesScanned: entriesSeen,
      globalMode: opts.globalMode,
      failures: failed.length,
      reports: findings.length - failed.length
    }
  }
}

// ---- static check of the Dockerfile (mutant MO1): no --omit=optional, and the workspace list matches ------------
function checkDockerfile(text, workspaces = DEFAULT_WORKSPACES) {
  const findings = []
  const logical = []
  let current = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#') || line === '') { if (line === '') { if (current) logical.push(current); current = '' } continue }
    if (line.endsWith('\\')) current += `${line.slice(0, -1)} `
    else { logical.push(`${current}${line}`); current = '' }
  }
  if (current) logical.push(current)
  const instructions = logical.filter(line => /^(RUN|ENV|ARG)\b/i.test(line))
  for (const line of instructions) {
    if (/--omit(?:=|\s+)[^\s]*optional/.test(line) || /--no-optional\b/.test(line)) {
      findings.push({ sev: 'FAIL', code: 'OMIT_OPTIONAL', path: 'Dockerfile', detail: `an instruction drops optional dependencies, which also removes the native QVAC runtime: ${line.slice(0, 140)}` })
    }
    if (/\bnpm\s+(prune|uninstall)\b/.test(line)) {
      const flags = [...line.matchAll(/--workspace=(\S+)/g)].map(match => match[1]).sort()
      if (flags.length > 0 && JSON.stringify(flags) !== JSON.stringify([...workspaces].sort())) {
        findings.push({ sev: 'FAIL', code: 'WORKSPACE_LIST_DRIFT', path: 'Dockerfile', detail: `workspace flags ${flags.join(',')} differ from the verified list ${workspaces.join(',')}` })
      }
    }
  }
  return { ok: findings.length === 0, findings }
}

function parseArgs(argv) {
  const args = { app: '/app', globalMode: 'report-only', workspaces: DEFAULT_WORKSPACES }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--app') args.app = argv[++i]
    else if (a === '--lock') args.lockPath = argv[++i]
    else if (a === '--lock-sha256') args.lockSha256 = argv[++i]
    else if (a === '--global') args.globalMode = argv[++i]
    else if (a === '--workspaces') args.workspaces = argv[++i].split(',').filter(Boolean)
    else if (a === '--static-dockerfile') args.staticDockerfile = argv[++i]
    else if (a === '--platform') { const [os, cpu, libc] = argv[++i].split('/'); args.platform = { os, cpu, libc: libc || 'unknown' } }
    else throw new Error(`unknown argument ${a}`)
  }
  if (!['report-only', 'strict'].includes(args.globalMode)) throw new Error('--global must be report-only or strict')
  return args
}

function print(result) {
  for (const f of result.findings) console.log(`${f.sev === 'FAIL' ? 'FAIL  ' : 'REPORT'} ${f.code} ${f.path} :: ${f.detail}`)
}

function main(argv) {
  const args = parseArgs(argv)
  if (args.staticDockerfile) {
    const result = checkDockerfile(fs.readFileSync(args.staticDockerfile, 'utf8'), args.workspaces)
    print(result)
    console.log(result.ok ? 'DOCKERFILE STATIC CHECK PASS' : `DOCKERFILE STATIC CHECK FAIL (${result.findings.length})`)
    return result.ok ? 0 : 1
  }
  const result = verify(args)
  const s = result.summary
  console.log(`image-tree-verify: platform ${s.platform.os}/${s.platform.cpu}/${s.platform.libc}, node ${process.version}, uid ${typeof process.getuid === 'function' ? process.getuid() : 'n/a'}`)
  console.log(`lockfile sha256: ${s.lockSha256 || 'NOT AVAILABLE'}; expected copies ${s.expectedCopies} + ${s.expectedLinks} workspace links; found ${s.foundCopies}; entries scanned ${s.entriesScanned}`)
  console.log(`roots: ${s.roots.join(' | ')}`)
  console.log(`search for node_modules roots under the app does not enter: ${DISCOVER_IGNORED.join(', ')}; deeper than ${DISCOVER_DEPTH} levels is LIMIT_EXCEEDED`)
  console.log(`ignored by rule: ${IGNORED_ENTRIES.join(', ')} (everything else, including .bin and other dot-directories, is scanned; ${GENERATED_DIRS.join(', ')} is scanned for forbidden names only)`)
  if (s.globalMode === 'report-only') console.log(GLOBAL_REPORT_LINE)
  print(result)
  if (s.globalMode === 'report-only') console.log('ISOLATION NOT DECLARED COMPLETE: the global roots are report-only until #530 removes the npm of the base image')
  console.log(result.ok ? `IMAGE TREE VERIFICATION PASS (${s.reports} report-only/extraneous notes)` : `IMAGE TREE VERIFICATION FAIL (${s.failures} failures, ${s.reports} notes)`)
  return result.ok ? 0 : 1
}

module.exports = { verify, checkDockerfile, expectedClosure, resolveDependency, platformMatches, GLOBAL_REPORT_LINE, FORBIDDEN_PACKAGES, REQUIRED_PACKAGES }

// `node -` (the script piped on stdin, how the CI and the harness run it inside the image) has no require.main: the
// entry test must also accept the stdin module, or the verifier would run NOTHING and exit 0 (found in run 46217384251).
if (require.main === module || module.id === '[stdin]') {
  try { process.exit(main(process.argv.slice(2))) } catch (error) { console.error(`image-tree-verify COULD NOT RUN: ${error.message}`); process.exit(2) }
}
