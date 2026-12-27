// Migration lint (CI gate). Reads prisma/migrations/*/migration.sql and checks, WITHOUT any database:
//   1. well-formed directories (14-digit UTC timestamp prefix, migration.sql present, unique, in order);
//   2. immutability: a migration listed in the baseline must still have the exact SHA-256 recorded for it
//      (the server compares Prisma's stored checksum with these bytes, so an edited applied migration is an outage);
//   3. classification of every migration NOT in the baseline as additive / potentially-destructive / destructive,
//      and a refusal to accept a non-additive one that does not carry an explicit, reasoned annotation:
//          -- migration-class: contract: <why this is safe, which release stopped using the old shape (>= 20 chars)>
//      The annotation is the author's statement that the expand/contract steps in docs/MIGRATIONS.md were followed.
// Adding a migration to the baseline is a reviewed change (`--write-baseline`); it freezes the file's bytes.
//
// EXTENSION (DEP-022, CTO 31 amendments 04/05): history that reached main after this baseline was written (25 migrations, main b323fb2a) is reconciled by a
// reviewed EXTENSION FILE instead of editing any SQL (an annotation would change the checksum of an applied migration). Each entry carries the exact SHA-256,
// the mechanical class this script computes, and an individual review (real class + reason). An entry is enforced only when its directory exists (the chain
// branch does not contain main's migrations yet): a present file with another hash is an EDITED migration. The one historical duplicate timestamp is tolerated
// only for the identified pair, bound to both names AND both hashes; any other collision, including against a historical timestamp, is a violation.
//
// PREVIOUS SERVER: every migration outside the baseline and the extension says whether the server version before it can work on the new schema, whatever
// its class: `-- previous-server: refuse: <reason>` or `-- previous-server: ok: <reason>` (>= 20 chars), one line in the SQL. "refuse" must also be on
// deploy/self-host/contract-migrations.list and create a table in "public" that stays; a migration that drops, renames or moves a table, or drops
// a schema, must itself be "refuse" and create another. The 21 published before this rule are answered in a closed record, bound to their SHA-256.
//
//   node scripts/migration-lint.js [--dir prisma/migrations] [--baseline scripts/migration-lint.baseline.json]
//                                  [--extension scripts/migration-lint.extension-20261129.json]
//                                  [--write-baseline] [--verify-extension] [--json]
// Exit: 0 clean, 1 violations, 2 the lint could not run.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ADDITIVE = 'additive'
const POTENTIAL = 'potentially-destructive'
const DESTRUCTIVE = 'destructive'
const RANK = { [ADDITIVE]: 0, [POTENTIAL]: 1, [DESTRUCTIVE]: 2 }
const DEFAULT_EXTENSION = 'scripts/migration-lint.extension-20261129.json'
const DEFAULT_PUBLISHED = 'scripts/migration-previous-server.published.json'

// One pass over the SQL text. Comments, string literals and quoted identifiers are tokenized INDEPENDENTLY of each other, so an apostrophe inside a `--`
// comment (trade's) can never open a "string" that swallows real SQL, and `--` inside a string is not a comment. Dollar-quoted bodies hold text, not DDL,
// EXCEPT the body of a `DO $x$ ... $x$` block, which RUNS at migration time: its body is kept (and scanned) and the block is counted.
function scan(sql, keepDo = true) { // keepDo false: a DO body is text too
  let out = ''
  let doBlocks = 0
  const comments = [] // `--` comments of the file itself, not of a string or a function body
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    const d = sql[i + 1]
    if (c === '-' && d === '-') { // line comment: to the end of the line
      const j = sql.indexOf('\n', i)
      out += ' '
      comments.push(sql.slice(i, j < 0 ? n : j).trimEnd())
      i = j < 0 ? n : j
      continue
    }
    if (c === '/' && d === '*') { // block comment (PostgreSQL nests them)
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2 } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2 } else i++
      }
      out += ' '
      continue
    }
    if (c === "'") { // string literal ('' is an escaped quote)
      i++
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2
        else if (sql[i] === "'") { i++; break } else i++
      }
      out += "''"
      continue
    }
    if (c === '"') { // quoted identifier: copied as written ("" is an escaped quote)
      let j = i + 1
      while (j < n) {
        if (sql[j] === '"' && sql[j + 1] === '"') j += 2
        else if (sql[j] === '"') break
        else j++
      }
      out += sql.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 80))
      if (m) {
        const tag = m[0]
        const end = sql.indexOf(tag, i + tag.length)
        if (end < 0) { out += sql.slice(i); i = n; break }
        const body = sql.slice(i + tag.length, end)
        if (keepDo && /\bDO\s+(?:LANGUAGE\s+\w+\s+)?$/i.test(out)) {
          const inner = scan(body)
          doBlocks += 1 + inner.doBlocks
          out += ' ' + inner.text + ' '
        } else out += "''"
        i = end + tag.length
        continue
      }
    }
    out += c
    i++
  }
  return { text: out, doBlocks, comments }
}
function stripNoise(sql) { return scan(sql).text }
function dropParens(statement) {
  let s = statement
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(/\([^()]*\)/g, ' ') }
  return s
}

// [class, regex, label, optional table-capture], matched per statement (parenthesised groups removed so `DECIMAL(10,2)` cannot split an action).
const RULES = [
  [DESTRUCTIVE, /\bDROP\s+TABLE\b/i, 'DROP TABLE'],
  [DESTRUCTIVE, /\bDROP\s+COLUMN\b/i, 'DROP COLUMN'],
  [DESTRUCTIVE, /\bDROP\s+(SCHEMA|TYPE|DATABASE)\b/i, 'DROP SCHEMA/TYPE'],
  [DESTRUCTIVE, /\bTRUNCATE\b/i, 'TRUNCATE'],
  [DESTRUCTIVE, /\bDELETE\s+FROM\b/i, 'DELETE FROM'],
  [POTENTIAL, /\bDROP\s+(INDEX|CONSTRAINT|TRIGGER|FUNCTION|VIEW|DEFAULT)\b/i, 'DROP INDEX/CONSTRAINT/TRIGGER/FUNCTION/VIEW/DEFAULT'],
  // TYPE must directly follow the column name: a column that is merely CALLED "type" (ALTER COLUMN "type" DROP DEFAULT) is not a type change.
  [POTENTIAL, /\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i, 'ALTER COLUMN TYPE'],
  [POTENTIAL, /\bSET\s+NOT\s+NULL\b/i, 'SET NOT NULL'],
  [POTENTIAL, /\bRENAME\b/i, 'RENAME'],
  [POTENTIAL, /\bADD\s+COLUMN\b(?![^,;]*\bDEFAULT\b)[^,;]*\bNOT\s+NULL\b/i, 'ADD COLUMN NOT NULL without DEFAULT'],
  // Only a table that already existed can hold rows the new constraint rejects: a table created by this very migration is empty.
  [POTENTIAL, /\bCREATE\s+UNIQUE\s+INDEX\b/i, 'new UNIQUE constraint over existing rows', /\bON\s+"?(\w+)"?/i],
  [POTENTIAL, /\bALTER\s+TABLE\b[^;]*?\bADD\s+(CONSTRAINT\s+\S+\s+)?UNIQUE\b/i, 'new UNIQUE constraint over existing rows', /\bALTER\s+TABLE\s+(?:ONLY\s+)?"?(\w+)"?/i],
  [POTENTIAL, /\bALTER\s+TABLE\b[^;]*?\bADD\s+(CONSTRAINT\s+\S+\s+)?(FOREIGN\s+KEY|CHECK)\b/i, 'new FOREIGN KEY/CHECK over existing rows', /\bALTER\s+TABLE\s+(?:ONLY\s+)?"?(\w+)"?/i],
  // UPDATE may carry an alias ("UPDATE t c SET ..."), which a bare `UPDATE <table> SET` pattern misses.
  [POTENTIAL, /(^|\s)UPDATE\s+(?:ONLY\s+)?\S+(?:\s+(?:AS\s+)?\w+)?\s+SET\b/i, 'UPDATE'],
  // Rows written by a migration into a table that already existed are a data change ("backfill"), not schema expansion.
  [POTENTIAL, /\bINSERT\s+INTO\b/i, 'INSERT INTO an existing table (data backfill)', /\bINSERT\s+INTO\s+"?(\w+)"?/i],
]
// Data-changing statements can sit INSIDE parentheses (a CTE: WITH m AS (... DELETE FROM t ...) UPDATE t ...). Stripping parentheses is right for DDL type lists such as
// DECIMAL(10,2) but would hide those statements, so these rules are matched against the statement with its parentheses intact.
const DEEP = new Set(['DROP TABLE', 'DROP COLUMN', 'DROP SCHEMA/TYPE', 'TRUNCATE', 'DELETE FROM', 'UPDATE', 'INSERT INTO an existing table (data backfill)'])

function classify(sql) {
  const reasons = new Set()
  let klass = ADDITIVE
  const { text: clean, doBlocks } = scan(sql)
  if (doBlocks) { reasons.add('DO block (runs arbitrary SQL at migration time)'); klass = POTENTIAL }
  const created = new Set([...clean.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/gi)].map(m => m[1]))
  for (const raw of clean.split(';')) {
    const statement = dropParens(raw)
    for (const [c, re, label, table] of RULES) {
      // CREATE TRIGGER ... BEFORE TRUNCATE ON t installs a guard that REFUSES truncation; it is not a truncation.
      if (label === 'TRUNCATE' && /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b/i.test(statement)) continue
      const target = DEEP.has(label) ? raw : statement
      if (re.test(target) && !(table && created.has((target.match(table) || [])[1]))) {
        reasons.add(label)
        if (RANK[c] > RANK[klass]) klass = c
      }
    }
  }
  return { klass, reasons: [...reasons] }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const ANNOTATION = /^--\s*migration-class:\s*contract:\s*(.{20,})$/m
const PREVIOUS_SERVER = /^--\s*previous-server:/
const PREVIOUS_SERVER_LINE = /^-- previous-server: (refuse|ok): \S.{19,}$/
// Tables a migration certainly leaves in "public": plain CREATE TABLE statements of the file itself (not in a string, function or DO; not TEMP, not IF NOT EXISTS).
const CREATE_TABLE = /^\s*CREATE\s+TABLE\s+(?!IF\s+NOT\b)(?:"?public"?\s*\.\s*)?"?(\w+)"?\s*\(/i
const removals = (sql) => stripNoise(sql).split(';').filter(s => /\bDROP\s+(?:TABLE|SCHEMA)\b|\bALTER\s+TABLE\b[\s\S]*\b(?:SET\s+SCHEMA|RENAME\s+TO)\b/i.test(s))
function tablesLeft(sql) {
  const gone = removals(sql)
  return scan(sql, false).text.split(';').map(s => (s.match(CREATE_TABLE) || [])[1]).filter(t => t && !gone.some(s => new RegExp(`\\b${t}\\b|\\bDROP\\s+SCHEMA\\b.*\\bpublic\\b`, 'is').test(s)))
}
const EMPTY_EXTENSION = { migrations: {}, allowedDuplicateTimestamps: [] }

function lint({ dir, baseline, extension = EMPTY_EXTENSION, published = {} }) {
  const violations = []
  if (Object.keys(extension.migrations || {}).length) checkExtensionRecord({ baseline, extension }).forEach(p => violations.push(`extension: ${p}`))
  const rows = []
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
  const hashes = {}
  const byTimestamp = {}
  for (const name of names) {
    if (!/^\d{14}_[a-z0-9_]+$/i.test(name)) { violations.push(`${name}: directory name is not <14-digit timestamp>_<name>`); continue }
    const file = path.join(dir, name, 'migration.sql')
    if (!fs.existsSync(file)) { violations.push(`${name}: migration.sql is missing`); continue }
    hashes[name] = sha256(fs.readFileSync(file))
    ;(byTimestamp[name.slice(0, 14)] ||= []).push(name)
  }
  // Timestamps are unique. The ONE identified historical pair is tolerated only when both names and both hashes match the extension record exactly;
  // anything else (a third migration, a changed hash, a new migration colliding with a historical timestamp) is a violation.
  for (const [timestamp, group] of Object.entries(byTimestamp)) {
    if (group.length < 2) continue
    const allowed = (extension.allowedDuplicateTimestamps || []).some(a =>
      a.timestamp === timestamp &&
      Object.keys(a.migrations).length === group.length &&
      group.every(g => a.migrations[g] !== undefined && a.migrations[g] === hashes[g]))
    if (!allowed) group.slice(1).forEach(g => violations.push(`${g}: same timestamp as ${group[0]} (only the identified historical pair, bound to names and hashes, is tolerated)`))
  }
  for (const name of names) {
    if (!hashes[name]) continue
    const bytes = fs.readFileSync(path.join(dir, name, 'migration.sql'))
    const sql = bytes.toString('utf8')
    const { klass, reasons } = classify(sql)
    const hash = hashes[name]
    const fromExtension = !baseline.migrations[name] && Boolean(extension.migrations[name])
    const frozen = baseline.migrations[name] || extension.migrations[name]
    const row = { name, klass, reasons, sha256: hash, baseline: Boolean(frozen), extension: fromExtension, annotated: false }
    if (frozen) {
      if (frozen.previousServer) row.previousServer = frozen.previousServer
      if (frozen.sha256 !== hash) violations.push(`${name}: applied migration was EDITED (sha256 ${hash.slice(0, 12)} != baseline ${frozen.sha256.slice(0, 12)}); write a new migration instead`)
      else if (fromExtension && frozen.class !== klass) violations.push(`${name}: the extension records class ${frozen.class} but this script computes ${klass}; a changed rule needs a new individual review`)
    } else if (klass !== ADDITIVE) {
      row.annotated = ANNOTATION.test(sql)
      if (!row.annotated) {
        violations.push(`${name}: ${klass} (${reasons.join(', ')}) without "-- migration-class: contract: <reason>"; follow the expand/contract steps in docs/MIGRATIONS.md`)
      }
    }
    if (!frozen) {
      const known = published[name]
      const lines = scan(sql).comments.filter(c => PREVIOUS_SERVER.test(c))
      if (known) {
        row.previousServer = known.previousServer
        if (known.sha256 !== hash) violations.push(`${name}: applied migration was EDITED (sha256 ${hash.slice(0, 12)} != published ${known.sha256.slice(0, 12)}); write a new migration instead`)
      } else if (lines.length === 1 && PREVIOUS_SERVER_LINE.test(lines[0])) {
        row.previousServer = lines[0].match(PREVIOUS_SERVER_LINE)[1]
        const leaves = tablesLeft(sql).length > 0
        if (row.previousServer === 'refuse' && !leaves) violations.push(`${name}: "previous-server: refuse" also needs a plain CREATE TABLE in "public" that this migration keeps (docs/MIGRATIONS.md)`)
        if (row.previousServer === 'ok' && removals(sql).length) violations.push(`${name}: removes, renames or moves a table, so it must be "previous-server: refuse" and create another (docs/MIGRATIONS.md)`)
      } else violations.push(`${name}: needs exactly one line "-- previous-server: refuse: <reason>" or "-- previous-server: ok: <reason>" (20+ characters): can the server version before it work on the new schema? (docs/MIGRATIONS.md)`)
    }
    rows.push(row)
  }
  for (const name of Object.keys(baseline.migrations)) {
    if (!names.includes(name)) violations.push(`${name}: in the baseline but its directory is gone (a shipped migration must never be removed)`)
  }
  return { rows, violations }
}

// Record checks: they need only the extension file and the baseline, so they run on EVERY lint, not only under --verify-extension. Without them an extra entry plus a larger
// expectedCount would silently waive the annotation of a new migration, and the extension could grow or become a permanent exception. A tree that already folded an entry into
// the baseline fails here ("may only add"), which forces removing the file at the next --write-baseline.
function checkExtensionRecord({ baseline, extension }) {
  const problems = []
  const entries = Object.entries(extension.migrations || {})
  if (!/^[0-9a-f]{40}$/.test((extension.source && extension.source.main) || '')) problems.push('extension.source.main must be the exact 40-hex main SHA the hashes were taken from')
  if (typeof extension.sunset !== 'string' || !/release freeze/i.test(extension.sunset)) problems.push('extension.sunset is required: say when the extension is folded into the baseline (a temporary reconciliation, never a permanent exception)')
  if (entries.length !== extension.expectedCount) problems.push(`extension lists ${entries.length} migrations, expectedCount is ${extension.expectedCount}`)
  for (const [name, entry] of entries) {
    if (baseline.migrations[name]) { problems.push(`${name}: already in the baseline (the extension may only add; fold it and remove the file)`); continue }
    if (![ADDITIVE, POTENTIAL, DESTRUCTIVE].includes(entry.class) || !/^[0-9a-f]{64}$/.test(entry.sha256 || '')) problems.push(`${name}: class or sha256 is malformed`)
    const r = entry.reviewed
    if (!r || ![ADDITIVE, POTENTIAL, DESTRUCTIVE].includes(r.class) || typeof r.reason !== 'string' || r.reason.length < 40) problems.push(`${name}: individual review (class + reason of at least 40 characters) is missing`)
  }
  for (const a of extension.allowedDuplicateTimestamps || []) {
    for (const [name, hash] of Object.entries(a.migrations)) if (!extension.migrations[name] || extension.migrations[name].sha256 !== hash) problems.push(`duplicate pair ${a.timestamp}: ${name} is not an extension entry with that hash`)
  }
  return problems
}

// Tree checks (--verify-extension): against a tree that CONTAINS every migration the extension names (main, or a composition with main). Not for the chain branch, which lacks them.
function verifyExtension({ dir, baseline, extension }) {
  const problems = checkExtensionRecord({ baseline, extension })
  for (const [name, entry] of Object.entries(extension.migrations || {})) {
    if (baseline.migrations[name]) continue
    const file = path.join(dir, name, 'migration.sql')
    if (!fs.existsSync(file)) { problems.push(`${name}: not present in this tree, cannot verify`); continue }
    const bytes = fs.readFileSync(file)
    if (sha256(bytes) !== entry.sha256) problems.push(`${name}: sha256 differs from the reviewed record`)
    const computed = classify(bytes.toString('utf8')).klass
    if (entry.class !== computed) problems.push(`${name}: recorded class ${entry.class} but this script computes ${computed}`)
  }
  return problems
}

function main(argv, out = console) {
  const arg = (flag, dflt) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : dflt }
  const dir = arg('--dir', 'prisma/migrations')
  const baselineFile = arg('--baseline', 'scripts/migration-lint.baseline.json')
  const extensionFile = arg('--extension', DEFAULT_EXTENSION)
  const publishedFile = arg('--published', DEFAULT_PUBLISHED)
  try {
    const published = JSON.parse(fs.readFileSync(publishedFile, 'utf8'))
    if (published.schema !== 1 || typeof published.migrations !== 'object') throw new Error(`${publishedFile}: unexpected schema`)
    if (argv.includes('--write-baseline')) {
      const { rows, violations } = lint({ dir, baseline: { migrations: {} }, published: published.migrations })
      const structural = violations.filter(v => !/without "-- migration-class|exactly one line "-- previous-server/.test(v))
      if (structural.length) { structural.forEach(v => out.error(v)); return 1 }
      const migrations = {}
      for (const r of rows) migrations[r.name] = { class: r.klass, sha256: r.sha256, previousServer: r.previousServer } // no answer: the key is not written
      fs.writeFileSync(baselineFile, JSON.stringify({ schema: 1, migrations }, null, 2) + '\n')
      out.log(`baseline written: ${rows.length} migrations -> ${baselineFile}`)
      return 0
    }
    const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
    if (baseline.schema !== 1 || typeof baseline.migrations !== 'object') throw new Error(`${baselineFile}: unexpected schema`)
    let extension = EMPTY_EXTENSION
    if (fs.existsSync(extensionFile)) {
      extension = JSON.parse(fs.readFileSync(extensionFile, 'utf8'))
      if (extension.schema !== 1 || typeof extension.migrations !== 'object') throw new Error(`${extensionFile}: unexpected schema`)
    } else if (argv.includes('--extension') || argv.includes('--verify-extension')) throw new Error(`${extensionFile}: extension file not found`)
    if (argv.includes('--verify-extension')) {
      const problems = verifyExtension({ dir, baseline, extension })
      problems.forEach(p => out.error(`EXTENSION ${p}`))
      if (!problems.length) out.log(`extension verified: ${Object.keys(extension.migrations).length} migrations match the reviewed record`)
      return problems.length ? 1 : 0
    }
    const { rows, violations } = lint({ dir, baseline, extension, published: published.migrations })
    if (argv.includes('--json')) out.log(JSON.stringify({ rows, violations }, null, 2))
    else {
      const counts = rows.reduce((a, r) => ({ ...a, [r.klass]: (a[r.klass] || 0) + 1 }), {})
      out.log(`migration lint: ${rows.length} migrations (${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}); ${rows.filter(r => !r.baseline).length} new since the baseline${rows.some(r => r.extension) ? `, ${rows.filter(r => r.extension).length} reconciled by the extension` : ''}`)
      for (const r of rows.filter(r => !r.baseline)) out.log(`  NEW ${r.name}: ${r.klass}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''}${r.annotated ? ' [annotated]' : ''}`)
      violations.forEach(v => out.error(`VIOLATION ${v}`))
    }
    return violations.length ? 1 : 0
  } catch (error) {
    out.error(`migration lint COULD NOT RUN: ${error.message}`)
    return 2
  }
}

module.exports = { classify, scan, stripNoise, lint, verifyExtension, main, ADDITIVE, POTENTIAL, DESTRUCTIVE }
if (require.main === module) process.exit(main(process.argv.slice(2)))
