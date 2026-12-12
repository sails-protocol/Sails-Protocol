/**
 * External arbiter signer process. Run apart from the node, with its own secrets:
 *   ARBITER_SIGNER_SEED            the arbiter seed (never given to the node)
 *   ARBITER_SIGNER_NETWORK         mainnet | testnet | regtest (the networks a payout destination record names)
 *   ARBITER_SIGNER_AUTHORITIES     JSON {"<authorityId>": "<ed25519 public key hex>"}
 *   ARBITER_SIGNER_EXPLORER_URL    its own Esplora API base URL
 *   ARBITER_SIGNER_MAX_FEE_SATS    miner fee cap per round
 *   ARBITER_SIGNER_FEE_COLLECTION_ADDRESS  optional: where a protocol fee committed under a V1 fee policy may be paid
 *                                  (a V2 policy names its own); unset, such a fee is never signed
 *   ARBITER_SIGNER_LEDGER_PATH     JSON file: outpoints and decisions already signed (back it up with the seed)
 *   ARBITER_SIGNER_PORT / ARBITER_SIGNER_HOST (default 127.0.0.1)
 * Routes: POST /sign (checks in core.ts), GET /xpub (the value for the node's MULTISIG_ARBITER_XPUB).
 */
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import { checkAndSign, arbiterXpub, SignerRefusal, type Ledger, type SignerDeps } from './core'
import { destinationFitsNetwork } from '../../src/modules/open-settlement/payout-destination'

const signerNetwork = (v: string): SignerDeps['network'] => {
  if (v !== 'mainnet' && v !== 'testnet' && v !== 'regtest') throw new Error(`ARBITER_SIGNER_NETWORK must be mainnet, testnet or regtest, not ${v}`)
  return v
}
const required = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is required`)
  return v
}

export function fileLedger(file: string): Ledger {
  type State = { spends: Record<string, string>; decisions: Record<string, string> }
  const load = (): State => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as State : { spends: {}, decisions: {} })
  return {
    spendFor: (outpoint) => load().spends[outpoint],
    outpointFor: (disputeId) => load().decisions[disputeId],
    record: (outpoint, txid, disputeId) => {
      const s = load()
      s.spends[outpoint] = txid
      s.decisions[disputeId] = outpoint
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`)
      const fd = fs.openSync(tmp, 'w')
      fs.writeSync(fd, JSON.stringify(s))
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fs.renameSync(tmp, file)
    },
  }
}

export function startSigner(deps: SignerDeps, port: number, host = '127.0.0.1'): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.method === 'GET' && req.url === '/xpub') return reply(200, { xpub: arbiterXpub(deps) })
    if (req.method !== 'POST' || req.url !== '/sign') return reply(404, { code: 'NOT_FOUND' })
    let raw = ''
    req.on('data', (c) => { raw += c; if (raw.length > 1_000_000) req.destroy() })
    req.on('end', () => {
      Promise.resolve()
        .then(() => checkAndSign(JSON.parse(raw), deps))
        .then(({ signedPsbtBase64, txid }) => { console.log(`[arbiter-signer] signed ${txid}`); reply(200, { signedPsbtBase64 }) })
        .catch((err) => {
          const code = err instanceof SignerRefusal ? err.code : 'BAD_REQUEST'
          console.log(`[arbiter-signer] refused ${code}: ${(err as Error).message}`)
          reply(409, { code, message: (err as Error).message })
        })
    })
  })
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)))
}

if (require.main === module) {
  const explorerUrl = required('ARBITER_SIGNER_EXPLORER_URL').replace(/\/$/, '')
  const deps: SignerDeps = {
    seed: required('ARBITER_SIGNER_SEED'),
    network: signerNetwork(required('ARBITER_SIGNER_NETWORK')),
    authorities: JSON.parse(required('ARBITER_SIGNER_AUTHORITIES')) as Record<string, string>,
    maxFeeSats: Number(required('ARBITER_SIGNER_MAX_FEE_SATS')),
    feeCollectionAddress: process.env.ARBITER_SIGNER_FEE_COLLECTION_ADDRESS || undefined,
    ledger: fileLedger(required('ARBITER_SIGNER_LEDGER_PATH')),
    explorer: async (p) => {
      const r = await fetch(`${explorerUrl}${p}`)
      if (!r.ok) throw new Error(`explorer ${r.status} for ${p}`)
      return r.json()
    },
  }
  if (!Number.isInteger(deps.maxFeeSats) || deps.maxFeeSats <= 0) throw new Error('ARBITER_SIGNER_MAX_FEE_SATS must be a positive integer')
  if (deps.feeCollectionAddress && !destinationFitsNetwork(deps.feeCollectionAddress, deps.network)) throw new Error(`ARBITER_SIGNER_FEE_COLLECTION_ADDRESS is not a ${deps.network} address`)
  const port = Number(process.env.ARBITER_SIGNER_PORT ?? '8787')
  startSigner(deps, port, process.env.ARBITER_SIGNER_HOST ?? '127.0.0.1').then(() => console.log(`[arbiter-signer] listening on ${port}`))
}
