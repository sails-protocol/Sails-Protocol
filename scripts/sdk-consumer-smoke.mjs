#!/usr/bin/env node
// Installs the packed SDK tarballs into an empty consumer outside the repo and checks exports, types and imports.
// Usage: node scripts/sdk-consumer-smoke.mjs <dir with the 3 .tgz> [consumer dir]. Proves installation only: not signing, resume or recovery.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const repo = resolve(import.meta.dirname, '..')
const tgzDir = resolve(process.argv[2] ?? '')
const app = process.argv[3] ? resolve(process.argv[3]) : mkdtempSync(join(tmpdir(), 'sdk-consumer-'))
const PKGS = ['@satsails/p2p-schemas', '@satsails/p2p-trading-sdk', '@satsails/sdk-react']
const ENTRIES = { '@satsails/p2p-schemas': ['.'], '@satsails/p2p-trading-sdk': ['.', './bitcoin'], '@satsails/sdk-react': ['.'] }
const EXPECT = { // a few names per entry that an integrator uses; the full API is pinned by the SDK's own public-contract tests
  '@satsails/p2p-trading-sdk': ['SailsClient', 'MockWalletAdapter', 'generateKeypair', 'verifyOfferEnvelope', 'recoverEscrowKey'],
  '@satsails/p2p-trading-sdk/bitcoin': ['registerBitcoinEscrowChain'],
  '@satsails/sdk-react': ['SailsProvider', 'ReputationBadge', 'TradeCard'],
}
// Never inherit a user ~/.npmrc (it may hold a token): npm gets an empty user config unless one is given explicitly.
if (!process.env.npm_config_userconfig && !process.env.NPM_CONFIG_USERCONFIG) {
  process.env.npm_config_userconfig = join(mkdtempSync(join(tmpdir(), 'sdk-npmrc-')), 'empty.npmrc'); writeFileSync(process.env.npm_config_userconfig, '')
}
// Argument lists only, never a shell. On Windows npm is a .cmd, which needs a shell, so its CLI file runs under this node.
const node = (args, stdio = 'inherit') => execFileSync(process.execPath, args, { cwd: app, stdio })
const npm = (args) => process.platform === 'win32'
  ? node([join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args])
  : execFileSync('npm', args, { cwd: app, stdio: 'inherit' })
const fail = (msg) => { console.error(`FAIL ${msg}`); process.exitCode = 1 }

const tgz = readdirSync(tgzDir).filter((f) => f.endsWith('.tgz'))
if (tgz.length !== 3) throw new Error(`expected 3 tarballs in ${tgzDir}, found ${tgz.length}`)
mkdirSync(app, { recursive: true }) // a consumer dir given as an argument may not exist yet
if (!existsSync(join(app, 'package.json'))) writeFileSync(join(app, 'package.json'), '{"name":"sdk-consumer-smoke","version":"0.0.0","private":true}\n')
console.log(`consumer: ${app}`)
// Peers come from the registry; the SDK tarballs never do.
npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', ...tgz.map((f) => join(tgzDir, f)), 'react@19', 'react-dom@19', '@tanstack/react-query@5', '@types/react@19'])

const req = createRequire(join(app, 'package.json'))
for (const pkg of PKGS) {
  const root = join(app, 'node_modules', pkg)
  const pj = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const declared = new Set([...Object.keys(pj.dependencies ?? {}), ...Object.keys(pj.peerDependencies ?? {}), pj.name])
  // No internal import: every specifier in dist is relative inside dist, a node: builtin, or a declared dependency.
  for (const f of readdirSync(join(root, 'dist'))) {
    const src = readFileSync(join(root, 'dist', f), 'utf8')
    for (const [, spec] of src.matchAll(/(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*|^import\s+)["']([^"'\s]+)["']/gm)) {
      if (!/^(node:|\.{0,2}\/|[A-Za-z]:|@?[\w.-]+(\/[\w.@-]+)*$)/.test(spec)) continue // prose in a comment, not a module
      if (spec.startsWith('./')) { if (!existsSync(join(root, 'dist', spec))) fail(`${pkg}/dist/${f} imports missing ${spec}`); continue }
      if (spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:/.test(spec)) { fail(`${pkg}/dist/${f} imports ${spec}`); continue }
      if (spec.startsWith('node:')) continue
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      if (!declared.has(name) && !isBuiltin(name)) fail(`${pkg}/dist/${f} imports undeclared ${spec}`)
    }
  }
  for (const e of ENTRIES[pkg]) {
    const id = e === '.' ? pkg : `${pkg}/${e.slice(2)}`
    const cjs = req(id)
    // ESM through Node's own resolution of the package exports, from inside the consumer.
    const esm = JSON.parse(node(['--input-type=module', '-e', `const m = await import('${id}'); console.log(JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v]))))`], 'pipe').toString())
    for (const n of EXPECT[id] ?? []) { if (typeof cjs[n] !== 'function') fail(`require('${id}').${n}`); if (esm[n] !== 'function') fail(`import('${id}').${n}`) }
    if (!Object.keys(cjs).length) fail(`require('${id}') is empty`)
  }
}
// The Gen-2 signer stays workspace-only: no published path reaches it.
for (const id of ['@satsails/p2p-trading-sdk/workspace-bitcoin', '@satsails/p2p-trading-sdk/src/workspace-bitcoin']) {
  try { req.resolve(id); fail(`${id} resolves`) } catch {}
}
// Types: a consumer file importing every entry type-checks against the installed .d.ts, with the repo's own TypeScript.
writeFileSync(join(app, 'consumer.ts'), [
  "import { SailsClient, generateKeypair, type OfferEnvelopeContent } from '@satsails/p2p-trading-sdk'",
  "import { registerBitcoinEscrowChain } from '@satsails/p2p-trading-sdk/bitcoin'",
  "import * as schemas from '@satsails/p2p-schemas'",
  "import { SailsProvider } from '@satsails/sdk-react'",
  'export const used: unknown[] = [SailsClient, generateKeypair, registerBitcoinEscrowChain, schemas, SailsProvider]',
  "export type Offer = OfferEnvelopeContent['asset']", ''].join('\n'))
writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, skipLibCheck: false, jsx: 'react-jsx', types: [] }, files: ['consumer.ts'] }))
try { node([join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']) } catch { fail('consumer tsc') }
console.log(process.exitCode ? 'sdk consumer smoke: FAILED' : 'sdk consumer smoke: ok')

function isBuiltin(n) { return createRequire(import.meta.url)('node:module').builtinModules.includes(n) }
