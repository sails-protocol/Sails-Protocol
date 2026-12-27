/**
 * Escrow signer build: its own HTML and output, served from its own origin or opened from a local file. Not an input of
 * the Market build and not the identity signer.
 *   ESCROW_SIGNER_ENV=local npx vite build -c vite.escrow-signer.config.ts   (environments: src/escrow-signer/environments.ts)
 * One classic script and relative paths, so the versioned package also runs from a file (no module loading over
 * file://). The bundle is an allowlist: the signer's own source, the SDK's Gen-2 modules, the protocol schemas and the
 * packages below. Anything else entering the bundle fails the build.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { escrowSignerEnvironment } from './src/escrow-signer/environments'

const posix = (p: string) => p.replace(/\\/g, '/')
const SIGNER_SRC = posix(path.resolve(__dirname, 'src/escrow-signer')) + '/'
const SDK_SRC = posix(path.resolve(__dirname, '../sails-sdk/src')) + '/'
/** Only the Gen-2 modules of the SDK (escrow, spend, signer, the signing-request verifier and its link transport) and the helpers they import. */
const SDK_ALLOWED = /^(modules\/gen2-(escrow|spend|signer|escrow-verifier)\.ts|modules\/escrow-signing-transport\.ts|modules\/escrow-key-derivation\.ts|modules\/(bitcoin-)?escrow-signing\.ts|encoding\.ts)$/
const SIGNER_HTML = posix(path.resolve(__dirname, 'escrow-signer.html'))
/** npm packages allowed in the bundle: Bitcoin transactions, keys and the BIP-39 phrase. */
const ALLOWED_PACKAGES = /\/node_modules\/(@noble\/[^/]+|@scure\/[^/]+|@bitcoinerlab\/secp256k1|bitcoinjs-lib|bech32|bip174|bs58check|bs58|base-x|uint8array-tools|valibot|varuint-bitcoin)\//
const SCHEMAS_PACKAGE = /\/packages\/sails-p2p-schemas\//
/** The versioned package: shown on the page and written next to its files with their SHA-256 (no automatic update). */
const ENV = escrowSignerEnvironment(process.env.ESCROW_SIGNER_ENV) // absent or unknown: the build fails
export const ESCROW_SIGNER_VERSION = `0.5.0-${ENV.name}-${ENV.network}`
const OUT_DIR = path.resolve(__dirname, 'dist-escrow-signer')

function allowlist(): Plugin {
  const check = (raw: string, fail: (m: string) => void) => {
    if (raw.startsWith('\0') || raw.startsWith('__vite-browser-external')) return
    const id = posix(raw).split('?')[0]!
    const ok = id.includes('/node_modules/') ? ALLOWED_PACKAGES.test(id) : id.startsWith(SIGNER_SRC) || (id.startsWith(SDK_SRC) && SDK_ALLOWED.test(id.slice(SDK_SRC.length))) || SCHEMAS_PACKAGE.test(id) || id === SIGNER_HTML
    if (!ok) fail(`escrow signer bundle must not include ${id}`)
  }
  return {
    name: 'escrow-signer-allowlist',
    buildEnd() { for (const id of this.getModuleIds()) check(id, (m) => this.error(m)) },
    generateBundle(_o, bundle) {
      for (const out of Object.values(bundle)) if (out.type === 'chunk') for (const [id, m] of Object.entries(out.modules)) if (m.renderedLength > 0) check(id, (msg) => this.error(msg))
    },
  }
}

/** A classic script runs from file://; Vite emits a module script tag, so it is rewritten after the build. */
function classicScript(): Plugin {
  return {
    name: 'escrow-signer-classic-script',
    enforce: 'post',
    transformIndexHtml: { order: 'post', handler: (html) => html.replace(/<script type="module" crossorigin src="([^"]+)"><\/script>/, '<script defer src="$1"></script>').replace(/ crossorigin/g, '') },
  }
}

/** VERSION and SHA256SUMS (sha256sum format) of every file of the package, so a copy can be checked before it is opened. */
function versionedPackage(): Plugin {
  return {
    name: 'escrow-signer-versioned-package',
    closeBundle() {
      const files: string[] = []
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (!['SHA256SUMS', 'VERSION'].includes(e.name)) files.push(f) } }
      walk(OUT_DIR)
      const sums = files.sort().map((f) => `${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}  ${posix(path.relative(OUT_DIR, f))}`)
      fs.writeFileSync(path.join(OUT_DIR, 'VERSION'), ESCROW_SIGNER_VERSION + '\n')
      fs.writeFileSync(path.join(OUT_DIR, 'SHA256SUMS'), sums.join('\n') + '\n')
    },
  }
}

export default defineConfig({
  root: __dirname,
  base: './',
  publicDir: false, // the Market's public files never enter this package
  envPrefix: 'VITE_ESCROW_SIGNER_',
  plugins: [allowlist(), classicScript(), versionedPackage()],
  define: {
    __ESCROW_SIGNER_VERSION__: JSON.stringify(ESCROW_SIGNER_VERSION),
    // Fixed by the environment: the network, and where the signer may return automatically (exact origin + path).
    __ESCROW_SIGNER_NETWORK__: JSON.stringify(ENV.network),
    __ESCROW_SIGNER_RETURN_TO__: JSON.stringify(ENV.returnTo),
    __ESCROW_SIGNER_LOCALHOST__: JSON.stringify(ENV.localhost),
  },
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false, // a separate stylesheet: CSS injected by script would break style-src 'self'
    rollupOptions: { input: path.resolve(__dirname, 'escrow-signer.html'), output: { format: 'iife', entryFileNames: 'assets/escrow-signer.js', assetFileNames: 'assets/[name][extname]' } },
  },
  server: { port: Number(process.env.PORT) || 5190, strictPort: true },
})
