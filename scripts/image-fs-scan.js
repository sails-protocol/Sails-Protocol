// Gate script of .github/workflows/distroless-native-validation.yml (DEP-022 / CTO 31). Runs inside the server image with its own node:
// distroless has no shell/find, so walk the filesystem with node. Exits 1 when ANY setuid/setgid file, shell or package manager is found
// (the gate no longer depends on grepping this text), 0 otherwise. It prints the counts either way.
const fs = require('fs'), path = require('path')
const skip = new Set(['/proc', '/sys', '/dev'])
const sid = [], seen = { shells: [], pkg: [] }
let files = 0
function walk(d) {
  let es; try { es = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
  for (const e of es) {
    const p = path.join(d, e.name); if (skip.has(p)) continue
    let st; try { st = fs.lstatSync(p) } catch { continue }
    if (st.isDirectory()) { walk(p); continue }
    if (!st.isFile()) continue
    files++
    if (st.mode & 0o6000) sid.push(`${(st.mode & 0o7777).toString(8)} ${p}`)
    if (/\/(sh|bash|dash|ash|zsh|ksh|csh|tcsh|busybox)$/.test(p)) seen.shells.push(p)
    if (/\/(apt|apt-get|dpkg|apk|yum|dnf|pip|pip3|npm|npx|yarn|corepack)$/.test(p)) seen.pkg.push(p)
  }
}
walk('/')
console.log('files scanned:', files)
console.log('setuid/setgid files:', sid.length ? '\n  ' + sid.join('\n  ') : 'none')
console.log('shells:', seen.shells.length ? seen.shells.join(' ') : 'none')
console.log('package managers / npm:', seen.pkg.length ? seen.pkg.join(' ') : 'none')
console.log('uid', process.getuid(), 'node', process.version)
const bad = sid.length + seen.shells.length + seen.pkg.length
console.log(bad === 0 ? 'IMAGE SCAN PASS' : `IMAGE SCAN FAIL (${bad} findings)`)
process.exit(bad === 0 ? 0 : 1)
