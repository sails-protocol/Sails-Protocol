/**
 * The Arkade escrow script, built with the real `@arkade-os/sdk` (no mock): every leaf of the VTXO and of its
 * checkpoint, apart from the server's own unroll leaf, needs two of buyer, seller and arbiter.
 */
import { CSVMultisigTapscript, MultisigTapscript, VtxoScript, buildOffchainTx, decodeTapscript, scriptFromTapLeafScript } from '@arkade-os/sdk'
import { escrowVtxoScript, exitTimelockFor } from '../src/modules/open-settlement/lightning-hodl.provider'

const xOnly = (compressedHex: string) => Buffer.from(compressedHex, 'hex').subarray(1)
const buyerPk = xOnly('021744d7bd3cd8e7f62e7aa8f7db8292680b745d09f8f40377c4bbbc0136d4e299')
const sellerPk = xOnly('038e41e2cb09677fd4bde9f232871533925c4b628c25efdb9d572546293850ddd4')
const arbiterPk = Buffer.from('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex') // G
const serverPk = Buffer.from('c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5', 'hex') // 2G
const exitTimelock = { type: 'seconds' as const, value: 605184n }
const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'seconds', value: 86016n }, pubkeys: [serverPk] })

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const parties = new Map([[hex(buyerPk), 'buyer'], [hex(sellerPk), 'seller'], [hex(arbiterPk), 'arbiter']])
// Distinct parties named by a leaf: a key repeated twice still counts once.
const partiesIn = (pubkeys: Uint8Array[]) => [...new Set(pubkeys.map(hex).filter((k) => parties.has(k)).map((k) => parties.get(k)))].sort()
const leavesOf = (s: VtxoScript) => s.leaves.map((l) => decodeTapscript(scriptFromTapLeafScript(l)))

const built = escrowVtxoScript({ buyerPk, sellerPk, arbiterPk, serverPk }, exitTimelock)
const { vtxoScript } = built

describe("Arkade escrow script — two of three parties on every path", () => {
  it("has six leaves: three collaborative and three unilateral exits", () => {
    const leaves = leavesOf(vtxoScript)
    expect(leaves).toHaveLength(6)
    expect(leaves.filter((t) => MultisigTapscript.is(t))).toHaveLength(3)
    expect(leaves.filter((t) => CSVMultisigTapscript.is(t))).toHaveLength(3)
  })

  it("every collaborative leaf is one pair of parties plus the server key, exactly once", () => {
    const pairs = leavesOf(vtxoScript).filter((t) => MultisigTapscript.is(t)).map((t) => {
      const keys: Uint8Array[] = t.params.pubkeys
      expect(keys.filter((k) => hex(k) === hex(serverPk))).toHaveLength(1)
      expect(keys).toHaveLength(3)
      return partiesIn(keys).join('+')
    })
    expect(pairs.sort()).toEqual(['arbiter+buyer', 'arbiter+seller', 'buyer+seller'])
  })

  it("every unilateral exit is a CSV 2-of-2 on a pair, behind the server's exit delay, without the server key", () => {
    const exits = vtxoScript.exitPaths()
    expect(exits).toHaveLength(3)
    const pairs = exits.map((e) => {
      expect(e.params.timelock).toEqual(exitTimelock)
      expect(e.params.pubkeys).toHaveLength(2)
      expect(e.params.pubkeys.map(hex)).not.toContain(hex(serverPk))
      return partiesIn(e.params.pubkeys).join('+')
    })
    expect(pairs.sort()).toEqual(['arbiter+buyer', 'arbiter+seller', 'buyer+seller'])
  })

  it("no leaf can be spent by fewer than two parties", () => {
    for (const t of leavesOf(vtxoScript)) expect(partiesIn(t.params.pubkeys).length).toBeGreaterThanOrEqual(2)
  })

  it.each([
    ['RELEASE (buyer+seller)', 'buyerSeller', '512016209c877f691715b0307ed00571581a878de5efc550467f92b49444f7019b95'],
    ['ruling to the buyer (buyer+arbiter)', 'buyerArbiter', '51201e7b2b2344b577931c0eec9063daad8d97bd005830470e1a88bcd97f45ba4b35'],
    ['REFUND by ruling (seller+arbiter)', 'sellerArbiter', '51201b83226b09f1812cb077afbfd009eb1164846bc2e8ab82417cda643a7d6f1f14'],
  ] as const)("a %s checkpoint holds only the server's unroll leaf and the spent collaborative leaf", (_name, leafName, goldenOutput) => {
    const leaf = built[leafName]
    const input = { tapLeafScript: vtxoScript.findLeaf(hex(leaf.script)), tapTree: vtxoScript.encode(), txid: 'ab'.repeat(32), vout: 0, value: 100_000 }
    const { checkpoints } = buildOffchainTx([input], [{ script: Buffer.concat([Buffer.from('5120', 'hex'), arbiterPk]), amount: 100_000n }], unroll)
    const output = hex(checkpoints[0].getOutput(0).script!)
    expect(output).toBe(goldenOutput)
    const expected = new VtxoScript([unroll.script, leaf.script])
    expect(output).toBe(hex(expected.pkScript))
    // The only leaf without two parties is the server's own delayed unroll, which pays no party.
    const leaves = leavesOf(expected)
    expect(leaves).toHaveLength(2)
    const serverOnly = leaves.filter((t) => partiesIn(t.params.pubkeys).length === 0)
    expect(serverOnly.map((t) => hex(t.script))).toEqual([hex(unroll.script)])
    expect(leaves.filter((t) => partiesIn(t.params.pubkeys).length >= 2)).toHaveLength(1)
  })

  it("an advertised exit delay below 512 is blocks and from 512 on is seconds, as a bigint", () => {
    expect(exitTimelockFor(511n)).toEqual({ value: 511n, type: 'blocks' })
    expect(exitTimelockFor(512n)).toEqual({ value: 512n, type: 'seconds' })
    expect(exitTimelockFor(605184n)).toEqual(exitTimelock)
  })

  it("golden vectors: the escrow address is fixed for fixed keys and server terms, and differs from the earlier script's", () => {
    expect(hex(vtxoScript.pkScript)).toBe('51203bd28b39ec7970d469fad0bc20c8a073c1196cdd6d4186bdf367c572964583b3')
    const address = vtxoScript.address(undefined, serverPk).encode()
    expect(address).toBe('ark1qrrqglu5g8kh6mfsg4qxa9wq0nv9cauwfwxw70984wkqnw2uwz0w2w7j3vu7c7ts635l459uyry2qu7pr9kd6m2ps67lxe79w2tytqangulfqk')
    // The earlier script's address for the same keys (pairs without the server key, a 144-block buyer exit).
    expect(address).not.toBe('ark1qrrqglu5g8kh6mfsg4qxa9wq0nv9cauwfwxw70984wkqnw2uwz0wtvapesdpvpepjsw4shufga0cche78vv8fdmyefeup3zlm9kujd3knvn5j6')
  })
})
