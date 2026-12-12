// scripts/trivy-image-gate.js
//
//   node scripts/trivy-image-gate.js \
//        --scan server=trivy-report/trivy-server.json --image-id server=sha256:<id> --listing server=trivy-report/files-server.txt \
//        --scan migrate=trivy-report/trivy-migrate.json --image-id migrate=sha256:<id> --listing migrate=trivy-report/files-migrate.txt \
//        [--out trivy-report] [--config security/trivy-gate.json] \
//        [--exceptions security/trivy-exceptions.json] [--scanner security/trivy-scanner.json] [--version-file <file> ...]
//
// The vulnerability gate for the shipped images (CTO 31 DEP-022-TRIVY-04 D1). Input: Trivy JSON reports (OS packages AND
// the Node packages found anywhere in the image), the ImageID of the image the job built (docker image inspect) and the
// file listing of that same image (docker export | tar -t). Output: a Markdown report, a machine-readable summary, the raw
// reports untouched, and a verdict line `TRIVY-GATE-VERDICT: PASS|FAIL|ERROR`.
//
//   mode "observe" : diagnostic jobs only. Prints what WOULD fail and exits 0.
//   mode "enforce" : the final server and migration images. Any CRITICAL/HIGH finding without an applicable exception
//                    exits 1.
//   exit 2         : in BOTH modes, the gate could not decide: malformed exceptions file, unreadable report, report
//                    without ImageID/architecture, report without a detected OS or an OS-package result (a vacuous
//                    scan), ImageID different from the one the job built, missing file listing, any input for an image
//                    other than exactly server and migrate (a partial scan).
//   The mode comes only from a reviewed config file (security/trivy-gate.json unless --config names another); there is no --mode override.
//
// Exceptions (security/trivy-exceptions.json, schema 2) are never implicit. One entry applies to one finding only when
// id (case-insensitive), package, installed version, image label, architecture and ImageID (one of `digests`) are all
// equal, and only while approved <= now < expires, with expires - approved <= 14 days. The only accepted evidence is
// "component-absent": the vulnerable file is not in the image, and the gate itself checks that every `absentPaths`
// entry is missing from the listing of the exact image. A matching entry that is expired, scoped to another
// digest/architecture, or whose absent paths are present makes the finding block. Unused entries are listed.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const IMAGES = new Set(['server', 'migrate'])
const ARCHES = new Set(['amd64', 'arm64'])
const EVIDENCE_KINDS = new Set(['component-absent'])
const ID_RE = /^(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
const GK_REVIEW_RE = /^https:\/\/github\.com\/sails-protocol\/Sails-Protocol\/pull\/\d+#(issuecomment|pullrequestreview)-\d+$/
const INVENTORY_SHA_RE = /sha256:[0-9a-f]{64}/
const MAX_VALIDITY_DAYS = 14
const DAY_MS = 86400000
const SEVERITY_ORDER = { CRITICAL: 0, HIGH: 1 }

function isRealDate(text) {
  if (typeof text !== 'string' || !DATE_RE.test(text)) return false
  const d = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text
}
const dateMs = text => new Date(`${text}T00:00:00Z`).getTime()
const nonEmpty = v => typeof v === 'string' && v.trim() !== ''
const entryKey = e => [String(e.id).toLowerCase(), e.package, e.version, e.image, e.arch].join('|')

/** Validates the exceptions document against `now` (a Date, UTC). Pure. Returns { exceptions, errors }. */
function validateExceptions(doc, now) {
  const errors = []
  if (!doc || doc.schema !== 2 || !Array.isArray(doc.exceptions)) {
    return { exceptions: [], errors: ['exceptions file must be {"schema": 2, "exceptions": [...]} (schema 1 is no longer accepted)'] }
  }
  const nowMs = now.getTime()
  const exceptions = []
  const seen = new Map()
  doc.exceptions.forEach((e, i) => {
    const where = `exceptions[${i}]`
    if (!e || typeof e !== 'object') { errors.push(`${where}: not an object`); return }
    const p = []
    if (typeof e.id !== 'string' || !ID_RE.test(e.id)) p.push('id must be a CVE-YYYY-N or GHSA-xxxx-xxxx-xxxx id')
    if (!nonEmpty(e.package)) p.push('package is required')
    if (!nonEmpty(e.version)) p.push('version is required (exact installed version)')
    if (!IMAGES.has(e.image)) p.push('image must be exactly "server" or "migrate" (no wildcard)')
    if (!ARCHES.has(e.arch)) p.push('arch must be exactly "amd64" or "arm64"')
    if (!Array.isArray(e.digests) || e.digests.length === 0 || !e.digests.every(d => typeof d === 'string' && DIGEST_RE.test(d))) {
      p.push('digests must be a non-empty list of sha256:<64 hex> ImageIDs (no wildcard)')
    }
    const ev = e.evidence
    if (!ev || typeof ev !== 'object') p.push('evidence is required')
    else {
      if (!EVIDENCE_KINDS.has(ev.kind)) p.push('evidence.kind must be "component-absent"')
      if (typeof ev.detail !== 'string' || ev.detail.trim().length < 20) p.push('evidence.detail must be at least 20 characters')
      if (typeof ev.inventory !== 'string' || !INVENTORY_SHA_RE.test(ev.inventory)) p.push('evidence.inventory must name the run/artifact and the sha256:<64 hex> of the listing')
    }
    if (!Array.isArray(e.absentPaths) || e.absentPaths.length === 0 || !e.absentPaths.every(a => typeof a === 'string' && /^\/[^*/]/.test(a))) {
      p.push('absentPaths must be a non-empty list of absolute paths (globs * and ** allowed after the first segment)')
    }
    if (!nonEmpty(e.owner)) p.push('owner is required')
    if (typeof e.decision !== 'string' || e.decision.trim().length < 5) p.push('decision (reference) is required')
    if (typeof e.gkReview !== 'string' || !GK_REVIEW_RE.test(e.gkReview)) p.push('gkReview must be the URL of a GK-1 PR comment or review')
    if (!isRealDate(e.approved) || !isRealDate(e.expires)) p.push('approved and expires must be real YYYY-MM-DD dates (UTC)')
    else {
      if (dateMs(e.approved) > nowMs) p.push('approved is in the future')
      if (dateMs(e.expires) <= dateMs(e.approved)) p.push('expires must be after approved')
      if (dateMs(e.expires) - dateMs(e.approved) > MAX_VALIDITY_DAYS * DAY_MS) p.push(`validity exceeds ${MAX_VALIDITY_DAYS} days`)
    }
    if (p.length === 0) {
      const key = entryKey(e)
      if (seen.has(key)) p.push(`duplicate of exceptions[${seen.get(key)}] (same id, package, version, image and arch)`)
      else seen.set(key, i)
    }
    if (p.length > 0) errors.push(`${where}: ${p.join('; ')}`)
    else exceptions.push(e)
  })
  return { exceptions, errors }
}

/** Flattens one Trivy JSON report into findings of the gated severities. Pure. Throws on an unusable report. */
function flatten(report, image, severities) {
  if (!report || typeof report !== 'object' || (report.SchemaVersion === undefined && report.ArtifactName === undefined)) {
    throw new Error('not a Trivy JSON report')
  }
  const gated = new Set(severities)
  const findings = []
  for (const result of report.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      if (!gated.has(v.Severity)) continue
      findings.push({
        image,
        id: v.VulnerabilityID,
        pkg: v.PkgName,
        version: v.InstalledVersion,
        fixed: v.FixedVersion ?? '',
        severity: v.Severity,
        status: v.Status ?? '',
        klass: result.Class ?? '',
        path: v.PkgPath ?? '',
        title: (v.Title ?? '').slice(0, 120),
      })
    }
  }
  return findings
}

/** ImageID and architecture of the scanned artifact, from the report itself. Pure. Throws when either is missing. */
function scanMeta(report) {
  const imageId = report?.Metadata?.ImageID
  const arch = report?.Metadata?.ImageConfig?.architecture
  if (typeof imageId !== 'string' || !DIGEST_RE.test(imageId)) throw new Error('report has no Metadata.ImageID')
  if (typeof arch !== 'string' || arch === '') throw new Error('report has no Metadata.ImageConfig.architecture')
  // Trivy on an undetected/unsupported OS reports no OS and no os-pkgs result, so 0 findings would mean nothing.
  if (!nonEmpty(report.Metadata.OS?.Family)) throw new Error('report has no Metadata.OS.Family (OS not detected)')
  if (!(report.Results ?? []).some(r => r?.Class === 'os-pkgs')) throw new Error('report has no os-pkgs result')
  return { imageId, arch }
}

/** Parses a `docker export | tar -t` listing into a set of absolute paths. Pure. */
function parseListing(text) {
  const paths = new Set()
  for (const raw of String(text).split('\n')) {
    let p = raw.trim()
    if (p === '' || p === '.' || p === './') continue
    p = p.replace(/^\.\//, '').replace(/\/+$/, '')
    paths.add(p.startsWith('/') ? p : `/${p}`)
  }
  return paths
}

function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++ }
    else if (c === '*') re += '[^/]*'
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/** The absentPaths entries that ARE present in the listing (first hit of each). Pure. */
function presentPaths(absentPaths, listing) {
  const hits = []
  for (const glob of absentPaths) {
    const re = globToRegExp(glob)
    for (const p of listing) if (re.test(p)) { hits.push(p); break }
  }
  return hits
}

/**
 * Pure. scans: { [image]: { findings, imageId, arch, listing: Set<string> } }. now: Date (UTC).
 * Returns blocking/excepted plus every reason a matching entry did not apply.
 */
function evaluate({ scans, exceptionsDoc, now }) {
  const { exceptions, errors } = validateExceptions(exceptionsDoc, now)
  const nowMs = now.getTime()
  const used = new Set()
  const blocking = []
  const excepted = []
  const expiredMatches = []
  const scopeMismatches = []
  const absenceViolations = []
  for (const [image, scan] of Object.entries(scans)) {
    for (const f of scan.findings) {
      const same = exceptions.filter(e => e.id.toLowerCase() === String(f.id).toLowerCase() && e.package === f.pkg && e.version === f.version && e.image === image)
      const inScope = same.filter(e => e.arch === scan.arch && e.digests.includes(scan.imageId))
      if (same.length > 0 && inScope.length === 0) scopeMismatches.push({ ...f, arch: scan.arch, imageId: scan.imageId, exception: same[0] })
      const live = inScope.filter(e => dateMs(e.expires) > nowMs)
      if (inScope.length > 0 && live.length === 0) expiredMatches.push({ ...f, exception: inScope[0] })
      let applied = null
      for (const e of live) {
        const hits = presentPaths(e.absentPaths, scan.listing)
        if (hits.length === 0) { applied = e; break }
        absenceViolations.push({ ...f, exception: e, present: hits })
      }
      if (applied) { used.add(applied); excepted.push({ ...f, exception: applied }); continue }
      blocking.push(f)
    }
  }
  const order = f => (SEVERITY_ORDER[f.severity] ?? 9) * 1e6
  blocking.sort((a, b) => order(a) - order(b) || a.image.localeCompare(b.image) || a.pkg.localeCompare(b.pkg) || String(a.id).localeCompare(String(b.id)))
  return { blocking, excepted, expiredMatches, scopeMismatches, absenceViolations, unused: exceptions.filter(e => !used.has(e)), configErrors: errors }
}

function countsTable(findingsByImage) {
  const lines = ['| image | OS packages CRITICAL | OS packages HIGH | Node/other packages CRITICAL | Node/other packages HIGH |', '|---|---:|---:|---:|---:|']
  for (const [image, findings] of Object.entries(findingsByImage)) {
    const n = (os, sev) => findings.filter(f => (f.klass === 'os-pkgs') === os && f.severity === sev).length
    lines.push(`| ${image} | ${n(true, 'CRITICAL')} | ${n(true, 'HIGH')} | ${n(false, 'CRITICAL')} | ${n(false, 'HIGH')} |`)
  }
  return lines.join('\n')
}

function groupedRows(list, max = 250) {
  const groups = new Map()
  for (const f of list) {
    const key = `${f.image}|${f.klass}|${f.pkg}|${f.version}|${f.severity}`
    if (!groups.has(key)) groups.set(key, { ...f, ids: [] })
    groups.get(key).ids.push(f.id)
  }
  const rows = [...groups.values()].map(g =>
    `| ${g.image} | ${g.klass === 'os-pkgs' ? 'OS' : 'Node/other'} | \`${g.pkg}@${g.version}\` | ${g.severity} | ${g.ids.slice(0, 4).join(', ')}${g.ids.length > 4 ? ` (+${g.ids.length - 4})` : ''} | ${g.fixed || 'no fix yet'}${g.status ? ` (${g.status})` : ''} | ${g.path ? `\`${g.path}\`` : ''} |`,
  )
  const shown = rows.slice(0, max)
  if (rows.length > max) shown.push(`| … | | ${rows.length - max} more packages not shown (see the JSON summary) | | | | |`)
  return ['| image | layer | package | severity | ids | fixed in | path |', '|---|---|---|---|---|---|---|', ...shown].join('\n')
}

/** Entry skeletons for the blocking findings, to help preparation. Written to the summary only, never applied. */
function candidates(blocking, scans) {
  return blocking.map(f => ({
    id: f.id, package: f.pkg, version: f.version, image: f.image, arch: scans[f.image].arch, digests: [scans[f.image].imageId],
    evidence: { kind: 'component-absent', detail: 'TODO', inventory: `TODO run/artifact + ${scans[f.image].listingSha}` },
    absentPaths: ['TODO'], owner: 'TODO', decision: 'TODO', gkReview: 'TODO', approved: 'TODO', expires: 'TODO',
  }))
}

const verdictOf = ({ result, notRun }) =>
  result.configErrors.length > 0 || notRun.length > 0 ? 'ERROR' : result.blocking.length > 0 ? 'FAIL' : 'PASS'

function render({ mode, scanner, versionTexts, notRun, scans, result, now, verdict }) {
  const out = []
  out.push('# Image vulnerability gate (Trivy)', '')
  const label = verdict === 'ERROR' ? 'GATE COULD NOT DECIDE (exit 2)' : mode === 'enforce' ? verdict : verdict === 'FAIL' ? 'OBSERVE MODE — THIS WOULD FAIL' : 'OBSERVE MODE — this would pass'
  out.push(`**Verdict: ${label}**  ·  mode: \`${mode}\`  ·  now (UTC): ${now.toISOString()}`, '')
  out.push(`Scanner: \`${scanner.image}@${scanner.digest}\` (Trivy ${scanner.version}), gated severities: CRITICAL, HIGH. The raw Trivy reports are kept next to this file.`, '')
  for (const [lbl, text] of Object.entries(versionTexts)) out.push(`<details><summary>trivy version / vulnerability DB (${lbl})</summary>`, '', '```', text.trim(), '```', '</details>', '')
  if (notRun.length > 0) out.push('## GATE DID NOT RUN for: ' + notRun.map(u => `${u.image} (${u.reason})`).join('; '), '')
  if (result.configErrors.length > 0) out.push('## Configuration errors', ...result.configErrors.map(e => `- ${e}`), '')
  out.push('## Scanned artifacts', '', '| image | ImageID | arch | file listing sha256 |', '|---|---|---|---|')
  for (const [image, s] of Object.entries(scans)) out.push(`| ${image} | \`${s.imageId}\` | ${s.arch} | \`${s.listingSha}\` |`)
  out.push('')
  out.push('## Findings by image', '', countsTable(Object.fromEntries(Object.entries(scans).map(([i, s]) => [i, s.findings]))), '')
  out.push(`## Blocking findings (${result.blocking.length}) — CRITICAL/HIGH without an applicable exception`, '', result.blocking.length ? groupedRows(result.blocking) : '_none_', '')
  out.push(`## Excepted findings (${result.excepted.length})`, '')
  if (result.excepted.length) {
    out.push('| image | package | id | owner | decision | expires | evidence | GK-1 review |', '|---|---|---|---|---|---|---|---|')
    for (const f of result.excepted) out.push(`| ${f.image} | \`${f.pkg}@${f.version}\` | ${f.id} | ${f.exception.owner} | ${f.exception.decision} | ${f.exception.expires} | ${f.exception.evidence.detail} (absent: ${f.exception.absentPaths.join(', ')}) | ${f.exception.gkReview} |`)
  } else out.push('_none_')
  out.push('')
  if (result.scopeMismatches.length) out.push('## DIGEST/ARCH MISMATCH: an entry exists but was not approved for this artifact (the finding blocks)', ...result.scopeMismatches.map(f => `- ${f.id} ${f.pkg}@${f.version} (${f.image}) — scanned ${f.arch} ${f.imageId}; entry is for ${f.exception.arch} ${f.exception.digests.join(', ')}`), '')
  if (result.expiredMatches.length) out.push('## EXPIRED exceptions that matched a finding (the finding blocks)', ...result.expiredMatches.map(f => `- ${f.id} ${f.pkg}@${f.version} (${f.image}) — owner ${f.exception.owner}, expired ${f.exception.expires}`), '')
  if (result.absenceViolations.length) out.push('## ABSENT PATHS ARE PRESENT in the image (the finding blocks)', ...result.absenceViolations.map(f => `- ${f.id} ${f.pkg}@${f.version} (${f.image}) — present: ${f.present.join(', ')}`), '')
  if (result.unused.length) out.push('## Unused exceptions (remove them)', ...result.unused.map(e => `- ${e.id} ${e.package}@${e.version} (${e.image}/${e.arch}), expires ${e.expires}`), '')
  return out.join('\n')
}

function parseArgs(argv) {
  const args = { scans: [], imageIds: [], listings: [], versionFiles: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--scan') args.scans.push(argv[++i])
    else if (a === '--image-id') args.imageIds.push(argv[++i])
    else if (a === '--listing') args.listings.push(argv[++i])
    else if (a === '--version-file') args.versionFiles.push(argv[++i])
    else if (['--out', '--config', '--exceptions', '--scanner'].includes(a)) args[a.slice(2)] = argv[++i]
    else throw new Error(`unexpected argument ${a}`)
  }
  return args
}

function labelled(specs, what) {
  const map = {}
  for (const spec of specs) {
    const at = String(spec).indexOf('=')
    const image = String(spec).slice(0, at)
    if (at < 1 || !IMAGES.has(image)) throw new Error(`${what} label must be server or migrate, got ${spec}`)
    map[image] = String(spec).slice(at + 1)
  }
  return map
}

function main(argv, env = process.env, now = new Date()) {
  const args = parseArgs(argv)
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  const config = read(args.config ?? 'security/trivy-gate.json')
  const scanner = read(args.scanner ?? 'security/trivy-scanner.json')
  const exceptionsDoc = read(args.exceptions ?? 'security/trivy-exceptions.json')
  const mode = config.mode
  if (mode !== 'observe' && mode !== 'enforce') throw new Error(`mode must be observe or enforce, got ${mode}`)
  const severities = config.severities ?? ['CRITICAL', 'HIGH']
  const reports = labelled(args.scans, '--scan')
  const expectedIds = labelled(args.imageIds, '--image-id')
  const listingFiles = labelled(args.listings, '--listing')
  if (Object.keys(reports).length === 0) throw new Error('no --scan given')

  const scans = {}
  const notRun = []
  // Exactly server AND migrate, each with scan, ImageID and listing: a partial scan is not a pass.
  for (const image of IMAGES) {
    if (!reports[image]) notRun.push({ image, reason: 'no --scan given for this image' })
  }
  for (const [image, file] of Object.entries(reports)) {
    try {
      const report = read(file)
      const findings = flatten(report, image, severities)
      const { imageId, arch } = scanMeta(report)
      if (!expectedIds[image]) throw new Error('no --image-id given for this image')
      if (expectedIds[image] !== imageId) throw new Error(`report ImageID ${imageId} is not the built image ${expectedIds[image]}`)
      if (!listingFiles[image]) throw new Error('no --listing given for this image')
      const listingText = fs.readFileSync(listingFiles[image], 'utf8')
      const listing = parseListing(listingText)
      if (listing.size === 0) throw new Error('empty file listing')
      const listingSha = `sha256:${crypto.createHash('sha256').update(listingText).digest('hex')}`
      scans[image] = { findings, imageId, arch, listing, listingSha }
    } catch (error) {
      notRun.push({ image, reason: String(error.message).slice(0, 160) })
    }
  }
  const versionTexts = {}
  for (const file of args.versionFiles) { try { versionTexts[path.basename(file)] = fs.readFileSync(file, 'utf8') } catch { /* optional */ } }

  const result = evaluate({ scans, exceptionsDoc, now })
  const verdict = verdictOf({ result, notRun })
  const report = render({ mode, scanner, versionTexts, notRun, scans, result, now, verdict })
  const summary = {
    mode, now: now.toISOString(), verdict, scanner: `${scanner.image}@${scanner.digest}`, scannerVersion: scanner.version,
    gateDidNotRun: notRun, configErrors: result.configErrors,
    wouldFail: verdict !== 'PASS',
    artifacts: Object.fromEntries(Object.entries(scans).map(([i, s]) => [i, { imageId: s.imageId, arch: s.arch, listingSha256: s.listingSha }])),
    counts: Object.fromEntries(Object.entries(scans).map(([i, s]) => [i, { total: s.findings.length, os: s.findings.filter(x => x.klass === 'os-pkgs').length, node: s.findings.filter(x => x.klass !== 'os-pkgs').length }])),
    blocking: result.blocking,
    excepted: result.excepted,
    scopeMismatches: result.scopeMismatches.map(f => ({ id: f.id, pkg: f.pkg, image: f.image, arch: f.arch, imageId: f.imageId })),
    expiredMatches: result.expiredMatches.map(f => ({ id: f.id, pkg: f.pkg, image: f.image })),
    absenceViolations: result.absenceViolations.map(f => ({ id: f.id, pkg: f.pkg, image: f.image, present: f.present })),
    unusedExceptions: result.unused,
    candidateEntries: candidates(result.blocking, scans),
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true })
    fs.writeFileSync(path.join(args.out, 'trivy-gate-report.md'), report)
    fs.writeFileSync(path.join(args.out, 'trivy-gate-summary.json'), JSON.stringify(summary, null, 2))
  }
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, report + '\n')

  console.log(report.split('\n').find(l => l.startsWith('**Verdict')).replace(/\*\*/g, ''))
  console.log(`blocking: ${result.blocking.length}  excepted: ${result.excepted.length}  not run: ${notRun.length}`)
  for (const [image, s] of Object.entries(scans)) console.log(`  ${image} (${s.arch} ${s.imageId}): ${s.findings.length} CRITICAL/HIGH findings`)
  for (const e of result.configErrors) console.error(`CONFIG ERROR: ${e}`)
  for (const u of notRun) console.error(`GATE DID NOT RUN for ${u.image}: ${u.reason}`)
  const code = verdict === 'ERROR' ? 2 : verdict === 'FAIL' && mode === 'enforce' ? 1 : 0
  console.log(`TRIVY-GATE-VERDICT: ${verdict} (mode ${mode}, exit ${code})`)
  return code
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))) } catch (error) { console.error(`trivy image gate COULD NOT RUN: ${error.message}`); console.log('TRIVY-GATE-VERDICT: ERROR (exit 2)'); process.exit(2) }
}
module.exports = { validateExceptions, flatten, scanMeta, parseListing, presentPaths, evaluate, main, MAX_VALIDITY_DAYS }
