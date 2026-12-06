// Proves the two unminified builds of one commit differ only in the release profile module.
// Usage: node check-dist.mjs <release outDir> <rehearsal outDir>
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const unhash = (s) => s.replace(/-[A-Za-z0-9_-]{8}\.(js|css)/g, '.$1')
const files = (dir, sub = '') =>
  readdirSync(join(dir, sub), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(dir, join(sub, e.name)) : [join(sub, e.name)])
const load = (dir) =>
  files(dir)
    .map((f) => [unhash(f), unhash(readFileSync(join(dir, f)).toString('latin1'))])
    .sort(([a, x], [b, y]) => (a + '\0' + x < b + '\0' + y ? -1 : 1))

const PROFILE = [
  ['//#region src/lib/releaseProfile.ts', '//#region rehearsal/releaseProfile.ts'],
  ['releaseId: "release",', 'releaseId: "rehearsal-regtest",'],
  ['signingHold: true,', 'signingHold: false,'],
  ['network: "mainnet"', 'network: "regtest"'],
]
const fail = (why) => { console.error(`PROFILE DIST CHECK: FAIL (${why})`); process.exit(1) }

const [releaseDir, rehearsalDir] = process.argv.slice(2)
const release = load(releaseDir)
const rehearsal = load(rehearsalDir)
if (release.length !== rehearsal.length) fail('different file count')
const seen = []
release.forEach(([name, text], i) => {
  const [otherName, otherText] = rehearsal[i]
  if (name !== otherName) fail(`different files: ${name} / ${otherName}`)
  const a = text.split('\n')
  const b = otherText.split('\n')
  if (a.length !== b.length) fail(`different line count in ${name}`)
  a.forEach((line, n) => {
    if (line === b[n]) return
    const pair = PROFILE.findIndex(([x, y]) => line.trim() === x && b[n].trim() === y)
    if (pair < 0) fail(`unexpected difference in ${name}:${n + 1}`)
    seen.push(pair)
  })
})
// Each profile line exactly once: none missing, and no second copy of the module.
if (seen.sort().join() !== '0,1,2,3') fail(`profile lines differing: ${seen.join() || 'none'}`)
console.log('PROFILE DIST CHECK: PASS')
