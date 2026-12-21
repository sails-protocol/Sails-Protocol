import * as fs from 'fs'
import * as path from 'path'
import * as Sdk from '../src/index'
import { SailsClient } from '../src/client'

// What an integrating wallet sees: it coordinates a policy escrow through settlement.gen2 and passes each request to
// its signer, but never builds a policy or a PSBT, never derives escrow keys and never handles the #req/#res return.
const SRC = path.join(__dirname, '../src')
const read = (f: string) => fs.readFileSync(path.join(SRC, f), 'utf8')
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

/** Every name a module exports: `export { … }` lists and `export function|const|class|interface|type`. */
function exportedNames(text: string): string[] {
  const c = code(text)
  const listed = [...c.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)].flatMap((m) => m[1].split(','))
  const declared = [...c.matchAll(/export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
  return [...listed, ...declared].map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()!.trim()).filter(Boolean)
}

// The forbidden list is read from the modules that hold these helpers, so a new helper there is forbidden at once.
const FORBIDDEN = new Set([
  ...exportedNames(read('workspace-bitcoin.ts')), // Taproot policy and PSBT builders, checks and finalization
  ...exportedNames(read('modules/gen2-signer.ts')), // escrow key derivation and the reference signer
  ...exportedNames(read('modules/escrow-signing-transport.ts')), // the #req/#res return by navigation
])

const GEN2_CALLS = ['keyRound', 'answerKeyRound', 'possessionRequest', 'proveKeyPossession', 'destinationRequest', 'authorizeDestination', 'policyConfirmationRequest', 'confirmPolicy', 'depositRecordRequest', 'recordRecoveryFile', 'depositTransaction', 'spendRequest', 'submitSpend']

function methodNames(o: object): string[] {
  const names: string[] = []
  for (let p = Object.getPrototypeOf(o); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const n of Object.getOwnPropertyNames(p)) if (n !== 'constructor' && typeof (o as Record<string, unknown>)[n] === 'function') names.push(n)
  }
  return names
}

describe("SDK public contract for policy escrows", () => {
  it("the forbidden list holds the policy and PSBT builders, the key derivation and the #req/#res helpers", () => {
    for (const n of ['buildGen2Policy', 'gen2SpendPsbt', 'finalizeGen2Psbt', 'gen2AccountPath', 'Gen2Signer', 'escrowSigningFragment', 'readEscrowSigningFragment']) expect(FORBIDDEN).toContain(n)
  })

  it("the public entry exports none of them, as a value or as a type", () => {
    expect(Object.keys(Sdk).filter((n) => FORBIDDEN.has(n))).toEqual([])
    expect(exportedNames(read('index.ts')).filter((n) => FORBIDDEN.has(n))).toEqual([])
  })

  it("no public client method is one of them, and settlement.gen2 offers exactly its calls", () => {
    const client = new SailsClient({ baseUrl: 'http://localhost:3000' }) as unknown as Record<string, object>
    const modules = Object.keys(client).filter((k) => client[k] !== null && typeof client[k] === 'object')
    const methods = [...methodNames(client), ...modules.flatMap((m) => methodNames(client[m]).map((n) => `${m}.${n}`))]
    expect(methods.filter((n) => FORBIDDEN.has(n.split('.').pop()!))).toEqual([])
    expect(methodNames(client.settlement as unknown as { gen2: object }).length).toBeGreaterThan(0)
    expect(methodNames((client.settlement as unknown as { gen2: object }).gen2).sort()).toEqual([...GEN2_CALLS].sort())
  })

  it("the envelope and the common settlement.gen2 types name no transaction, output, amount or fee field", () => {
    for (const f of ['modules/escrow-signing.ts', 'modules/settlement-gen2.ts']) expect(code(read(f))).not.toMatch(/psbt|txHex|vout|sats|fee/i)
  })
})
