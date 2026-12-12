// Gate script of .github/workflows/distroless-native-validation.yml (DEP-022 / CTO 31). Runs INSIDE the server image.
// Usage: node qvac-model-completion-check.mjs /models/<file>.gguf
//
// 1. SANDBOX ASSERTIONS, before the model is touched. The docker flags (--user, --read-only, --network none, --cap-drop ALL,
//    --security-opt no-new-privileges) only configure the sandbox; this proves the process really runs inside it, so removing a flag
//    turns the gate red instead of passing silently. Every assertion prints the value it read, not only PASS.
// 2. A REAL @qvac/sdk model load, ONE chat completion, unload. Importing the SDK is not enough: the worker loads native addons that need
//    shared libraries (libatomic, libvulkan) a distroless image does not ship by default. Empty completion text fails (exit 3).
// Exit codes: 0 ok, 2 usage, 3 empty completion, 4 sandbox assertion failed.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { createHash } from 'node:crypto'

const modelSrc = process.argv[2]
if (!modelSrc) { console.error('usage: qvac-model-completion-check.mjs <model.gguf>'); process.exit(2) }

const evidence = {}
let failed = false
function assertion(name, value, ok, expected) {
  console.log(`ASSERT ${name} value=${value} expected=${expected} ${ok ? 'PASS' : 'FAIL'}`)
  evidence[name] = String(value)
  if (!ok) failed = true
}
const status = fs.readFileSync('/proc/self/status', 'utf8')
const field = (k) => (status.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')) || [, 'MISSING'])[1].trim()

// uid: not root
const uid = process.getuid()
assertion('uid', uid, uid !== 0, 'not 0')

// Capabilities. A non-root process has empty effective/permitted sets even WITHOUT --cap-drop, so CapEff alone would not catch a missing
// --cap-drop ALL: the bounding set (CapBnd) is what --cap-drop ALL empties.
for (const k of ['CapEff', 'CapPrm', 'CapAmb', 'CapBnd']) {
  const v = field(k)
  assertion(k, v, /^0+$/.test(v), 'all zero')
}

// NoNewPrivs (--security-opt no-new-privileges)
const nnp = field('NoNewPrivs')
assertion('NoNewPrivs', nnp, nnp === '1', '1')

// Root filesystem read-only. Writing to "/" proves nothing as a non-root user (EACCES even on a writable fs), so write where this uid
// OWNS the directory (the image's own /app/node_modules, chowned to 65532): only a read-only mount gives EROFS there.
const ownedDir = '/app/node_modules'
const ownedByUs = fs.statSync(ownedDir).uid === uid
assertion('write-probe-dir-owned-by-uid', ownedDir, ownedByUs, `owned by uid ${uid}`)
let writeErrno = 'NONE (write succeeded)'
try { const f = `${ownedDir}/.dep022-write-probe`; fs.writeFileSync(f, 'x'); fs.unlinkSync(f) } catch (e) { writeErrno = e.code || String(e) }
assertion('write-errno', writeErrno, writeErrno === 'EROFS', 'EROFS')
const rootMount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' ')).find((p) => p[4] === '/')
const rootOpts = rootMount ? rootMount[5] : 'MISSING'
assertion('rootfs-mount-options', rootOpts, rootMount !== undefined && rootOpts.split(',').includes('ro'), 'contains ro')

// Network: only loopback exists and an outbound connect fails with a routing error (ENETUNREACH/EHOSTUNREACH), not by chance (a timeout
// or a refusal would not prove the absence of a network). The positive control is the mutant that drops --network none.
const ifaces = Object.keys(os.networkInterfaces()).sort().join(',')
assertion('network-interfaces', ifaces, ifaces === 'lo', 'lo only')
const netErrno = await new Promise((resolve) => {
  const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 3000 })
  s.on('connect', () => { s.destroy(); resolve('CONNECTED') })
  s.on('timeout', () => { s.destroy(); resolve('TIMEOUT') })
  s.on('error', (e) => resolve(e.code || String(e)))
})
assertion('network-connect-errno', netErrno, netErrno === 'ENETUNREACH' || netErrno === 'EHOSTUNREACH', 'ENETUNREACH|EHOSTUNREACH')

console.log(`SANDBOX ${failed ? 'FAIL' : 'PASS'}`)
if (failed) process.exit(4)

// Real model: load, completion, unload.
const { loadModel, completion, unloadModel, close } = await import('@qvac/sdk')
const t0 = Date.now()
const id = await loadModel({ modelSrc, modelType: 'llm' })
console.log('LOADED', id, `${Date.now() - t0} ms`)
const run = completion({ modelId: id, history: [{ role: 'user', content: 'Reply with one short sentence about the sea.' }], stream: false })
const text = String(typeof run.text === 'string' ? run.text : await run.text)
console.log('COMPLETION_CHARS', text.length)
console.log('COMPLETION_SHA256', createHash('sha256').update(text).digest('hex'))
await unloadModel({ modelId: id })
console.log('UNLOADED')
try { await close?.() } catch { /* best effort */ }
console.log('EVIDENCE', JSON.stringify({ ...evidence, loaded: id, completionChars: text.length }))
process.exit(text.trim().length > 0 ? 0 : 3)
