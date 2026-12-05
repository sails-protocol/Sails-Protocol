// Scratch only: apply one recorded-address mutant by exact replacement; the original text must occur exactly once.
const fs = require('fs')
const PROV = 'src/modules/open-settlement/multisig.provider.ts'
const SVC = 'src/modules/open-settlement/escrow.service.ts'
const SWEEP = 'src/modules/open-settlement/multisig-funding-reorg-sweep.ts'
const M = {
  // the comparison removed
  R1: [PROV, 'if (!escrow.multisigAddr || script.p2wsh.address !== escrow.multisigAddr) {', 'if (false) {'],
  // an absent address accepted
  R2: [PROV, 'if (!escrow.multisigAddr || script.p2wsh.address !== escrow.multisigAddr) {', 'if (escrow.multisigAddr && script.p2wsh.address !== escrow.multisigAddr) {'],
  // funding (lock and replacement scan) re-derives without the check
  R3: [PROV, '    const { p2wsh } = this.recordedScript(escrow)\n    const address = p2wsh.address!\n', '    const { p2wsh } = this.buildScript(this.partiesFor(escrow))\n    const address = p2wsh.address!\n'],
  // rescan of the recorded outpoint re-derives without the check
  R4: [PROV, '      const { p2wsh } = this.recordedScript(escrow)\n      utxo = ', '      const { p2wsh } = this.buildScript(this.partiesFor(escrow))\n      utxo = '],
  // spends re-derive without the check
  R5: [PROV, 'this.recordedScript(escrow, parties)', 'this.buildScript(parties)'],
  // reconciliation re-derives without the check
  R6: [PROV, 'address = this.recordedScript(escrow).p2wsh.address', 'address = this.buildScript(this.partiesFor(escrow)).p2wsh.address'],
  // the service records a different lock address (the comparison only: the prefix keeps the type narrowing)
  R7: [SVC, 'escrow.multisigAddr && result.address !== escrow.multisigAddr) {', 'escrow.multisigAddr && result.address !== result.address) {'],
  // the sweep no longer passes the recorded address
  R8: [SWEEP, 'txLockVout: escrow.txLockVout, multisigAddr: escrow.multisigAddr,', 'txLockVout: escrow.txLockVout,'],
}
const [file, from, to] = M[process.argv[2]]
const src = fs.readFileSync(file, 'utf8')
const n = src.split(from).length - 1
if (n !== 1) { console.error(`MUTATE ${process.argv[2]}: expected exactly 1 occurrence in ${file}, found ${n}`); process.exit(2) }
fs.writeFileSync(file, src.replace(from, to))
console.log(`MUTATE ${process.argv[2]}: applied to ${file}`)
