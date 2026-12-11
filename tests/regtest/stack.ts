// Drives the regtest node and Esplora started by docker-compose.yml. Test-only; nothing here is product code.
import { execFileSync } from 'child_process'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { join } from 'path'

export const ESPLORA_URL = 'http://127.0.0.1:8094/regtest/api'

/** bitcoin-cli inside the esplora container. */
export function cli(...args: string[]): string {
  return execFileSync('docker', [
    'compose', '-f', join(__dirname, 'docker-compose.yml'), 'exec', '-T', 'esplora',
    '/srv/explorer/bitcoin/bin/bitcoin-cli', '-conf=/data/.bitcoin.conf', '-datadir=/data/bitcoin', ...args,
  ], { encoding: 'utf8' }).trim()
}

export async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 180_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last instanceof Error ? last.message : String(last)}` : ''}`)
}

export async function esplora(path: string, init?: RequestInit): Promise<string> {
  const res = await fetch(`${ESPLORA_URL}${path}`, init)
  const body = await res.text()
  if (!res.ok) throw new Error(`esplora ${path} answered ${res.status}: ${body.slice(0, 300)}`)
  return body
}

const MINER = 'harness-miner'
const minerCli = (...args: string[]) => cli(`-rpcwallet=${MINER}`, ...args)

/** Waits until Esplora has indexed everything the node has. */
export async function synced(): Promise<void> {
  const height = Number(cli('getblockcount'))
  await waitFor(`esplora to reach block ${height}`, async () => (Number(await esplora('/blocks/tip/height')) >= height ? true : undefined))
}

export async function mine(blocks: number): Promise<void> {
  minerCli('generatetoaddress', String(blocks), minerCli('getnewaddress'))
  await synced()
}

/** Node up, a miner wallet with mature coins, Esplora caught up. */
export async function startChain(): Promise<void> {
  await waitFor('bitcoind', async () => Number(cli('getblockcount')))
  try {
    cli('createwallet', MINER)
  } catch (err) {
    if (!cli('listwallets').includes(MINER)) throw err
  }
  await mine(101)
}

export function sendFromMiner(address: string, btc: string): string {
  // fee_rate (sat/vB) is explicit: a fresh regtest node has no fee estimate to fall back on.
  return minerCli('-named', 'sendtoaddress', `address=${address}`, `amount=${btc}`, 'fee_rate=2')
}

/** bitcoind estimates only from fee-paying transactions it saw confirmed: send some and mine until target 3 answers. */
export async function seedFeeEstimates(): Promise<number> {
  for (let block = 1; block <= 60; block++) {
    for (let i = 0; i < 4; i++) sendFromMiner(minerCli('getnewaddress'), '0.0001')
    await mine(1)
    const rate = (JSON.parse(await esplora('/fee-estimates')) as Record<string, number>)['3']
    if (rate) {
      console.log(`[harness] real estimate after ${block} blocks: ${rate} sat/vB (target 3)`)
      return rate
    }
  }
  // Esplora refreshes its estimates on a timer, so the last blocks may not show yet.
  return waitFor('a real fee estimate', async () => (JSON.parse(await esplora('/fee-estimates')) as Record<string, number>)['3'])
}

// The Esplora routes the multisig provider calls. Anything else is refused by the shim, so a request never chooses where
// the shim connects: the origin is fixed and every path segment is matched and re-encoded.
const FORWARDED = /^(GET \/(tx\/[0-9a-f]{64}(\/(hex|status|outspend\/\d+))?|blocks\/tip\/height|address\/[0-9a-z]+\/utxo)|POST \/tx)$/

/**
 * The product reads GET /fee-estimates. A fresh regtest chain has no estimate ({}), so this shim answers only that
 * path, with a declared fixed rate tests can move, and passes the routes above through 1:1. HARNESS_FEE_SHIM=off removes
 * it and seedFeeEstimates() makes bitcoind produce a real estimate instead.
 */
export const SHIM_FEE_SATS_PER_VBYTE = 2
/** What the node's market estimate says; a test may raise it to simulate a fee peak. */
export const market = { feeRate: SHIM_FEE_SATS_PER_VBYTE }
export async function startExplorer(): Promise<{ url: string; close: () => Promise<void> }> {
  if (process.env.HARNESS_FEE_SHIM === 'off') {
    console.log('[harness] FEE SHIM OFF: the product talks to Esplora directly')
    return { url: ESPLORA_URL, close: async () => {} }
  }
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/fee-estimates') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ '3': market.feeRate }))
        return
      }
      if (!FORWARDED.test(`${req.method} ${req.url}`)) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('shim: route not forwarded')
        return
      }
      const path = req.url!.split('/').map(encodeURIComponent).join('/')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const upstream = await fetch(`${ESPLORA_URL}${path}`, {
        method: req.method,
        ...(chunks.length ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
      })
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'text/plain' })
      res.end(Buffer.from(await upstream.arrayBuffer()))
    })().catch((err: unknown) => {
      console.log(`[harness] shim upstream error: ${err instanceof Error ? err.message : String(err)}`)
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('shim: upstream error')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  console.log(`[harness] FEE SHIM ACTIVE on ${url}: GET /fee-estimates = ${SHIM_FEE_SATS_PER_VBYTE} sat/vB (test value), provider routes passed through`)
  return { url, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}
