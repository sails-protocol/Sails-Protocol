#!/usr/bin/env node
/**
 * Pre-deploy check for migration 20261205120000 (exact MULTISIG fundedAmount). Run it AFTER the application is stopped
 * and BEFORE `migrate deploy` (docs/DEPLOYMENT.md 6.1.1.1). It prints one verdict line and exits 0 only on PASS:
 *
 *   ADMIN_DATABASE_URL=postgresql://... MULTISIG_EXPLORER_API_URL=https://.../api node scripts/db/predeploy-multisig-funds-check.js
 *
 * FAIL when any of these holds, or when it cannot be checked (no verdict, no promotion):
 *   - another client is connected to the database (the application must be stopped: no lock or round can start meanwhile);
 *   - a MULTISIG escrow holds funds (FUNDS_LOCKED, PAYMENT_PENDING, DISPUTED, EXPIRED);
 *   - a MULTISIG escrow has a pending round;
 *   - the explorer lists any UTXO (confirmed or not) at the address of ANY MULTISIG escrow: unfunded, funded or settled
 *     (after settlement the recorded outpoint is spent, so anything left there is a deposit not yet recorded);
 *   - an explorer request fails, times out or answers something that is not a UTXO list.
 * Reads only; writes nothing.
 */
const { Client } = require('pg')

const FUNDED_STATES = ['FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'EXPIRED']

async function check({ query, fetchUtxos }) {
  const failures = []
  const others = await query(
    `SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`)
  if (others[0].n > 0) failures.push(`${others[0].n} other client connection(s) to the database: stop the application first`)

  const funded = await query(
    `SELECT "id", "status" FROM public."escrows" WHERE "type" = 'MULTISIG' AND "status"::text = ANY($1::text[]) ORDER BY "id"`, [FUNDED_STATES])
  for (const e of funded) failures.push(`funded MULTISIG escrow ${e.id} (${e.status})`)

  const pending = await query(
    `SELECT p."escrowId" AS id, p."kind" FROM public."escrow_pending_transactions" p JOIN public."escrows" e ON e."id" = p."escrowId"
     WHERE e."type" = 'MULTISIG' ORDER BY p."escrowId"`)
  for (const p of pending) failures.push(`pending ${p.kind} round on MULTISIG escrow ${p.id}`)

  const addressed = await query(
    `SELECT "id", "multisigAddr" FROM public."escrows" WHERE "type" = 'MULTISIG' AND "multisigAddr" IS NOT NULL ORDER BY "id"`)
  for (const e of addressed) {
    let utxos
    try {
      utxos = await fetchUtxos(e.multisigAddr)
    } catch (err) {
      failures.push(`explorer check failed for escrow ${e.id} (${e.multisigAddr}): ${err.message}`)
      continue
    }
    if (!Array.isArray(utxos)) { failures.push(`explorer answered a non-list for escrow ${e.id} (${e.multisigAddr})`); continue }
    for (const u of utxos) failures.push(`unregistered deposit ${u.txid}:${u.vout} = ${u.value} sats at ${e.multisigAddr} (escrow ${e.id})`)
  }
  return { pass: failures.length === 0, failures, checkedAddresses: addressed.length }
}

function explorerFetcher(baseUrl, timeoutMs, fetchImpl = fetch) {
  const base = baseUrl.replace(/\/+$/, '')
  return async (address) => {
    const res = await fetchImpl(`${base}/address/${encodeURIComponent(address)}/utxo`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
}

async function main() {
  const url = process.env.ADMIN_DATABASE_URL
  const explorer = process.env.MULTISIG_EXPLORER_API_URL
  if (!url || !explorer) throw new Error('ADMIN_DATABASE_URL and MULTISIG_EXPLORER_API_URL are required (no default explorer)')
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    await client.query('SET search_path = pg_catalog, pg_temp')
    const result = await check({
      query: async (sql, params) => (await client.query(sql, params)).rows,
      fetchUtxos: explorerFetcher(explorer, Number(process.env.MULTISIG_EXPLORER_TIMEOUT_MS || 8000)),
    })
    for (const f of result.failures) console.log(`FAIL ${f}`)
    console.log(`checked ${result.checkedAddresses} MULTISIG escrow address(es)`)
    console.log(`PREDEPLOY MULTISIG FUNDS CHECK: ${result.pass ? 'PASS' : 'FAIL'}`)
    return result.pass
  } finally {
    await client.end()
  }
}

if (require.main === module) {
  main().then((pass) => process.exit(pass ? 0 : 1), (err) => {
    console.log(`FAIL ${err.message}`)
    console.log('PREDEPLOY MULTISIG FUNDS CHECK: FAIL')
    process.exit(1)
  })
}

module.exports = { check, explorerFetcher, FUNDED_STATES }
