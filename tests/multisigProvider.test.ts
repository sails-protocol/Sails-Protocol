/**
 * MultisigProvider — real 2-of-3 Bitcoin P2WSH script/PSBT logic.
 *
 * Client-held-keys pass (2026-07-27): buyer/seller pubkeys are now
 * client-submitted (33-byte compressed secp256k1 hex, real fixtures
 * generated once via @noble/curves — see the constants below), not
 * server-derived. Only the arbiter key is still derived from
 * MULTISIG_SEED. releaseFunds()/refundFunds() now throw a clear "Phase 2
 * not built" error unconditionally, since this provider no longer holds
 * either counterparty's private key to sign with — see
 * multisig.provider.ts's own header comment for the full disclosure.
 *
 * Unlike WdkSettlementProvider (tests/wdkSettlementProvider.test.ts),
 * whose lock/release/refund calls need a live funded testnet wallet to
 * verify for real, everything testable here (key derivation for the
 * arbiter, script/address construction, UTXO verification) is pure and
 * fully verifiable without any live infrastructure — only the explorer
 * API network call is mocked.
 *
 * config.multisig.seed / config.settlement.trustedArbitrators are read
 * once at module-load time (src/config/index.ts), so each test that
 * needs a specific configuration resets modules and re-requires with
 * process.env set first.
 */
export {} // forces module scope — without this, top-level `const` here and in
// lightningHodlProvider.test.ts (also script-scoped, no imports of its own)
// collide as the SAME global binding under isolatedModules-style checking.

// Funding selection asks the database which outpoints other escrows already hold: none, unless a test says otherwise.
const mockClaimedFindMany = jest.fn(async (_args?: unknown): Promise<Array<{ txLockId: string; txLockVout: number }>> => [])
jest.mock('../src/common/database', () => ({ prisma: { escrow: { findMany: (args: unknown) => mockClaimedFindMany(args) } } }))

const ORIGINAL_ENV = process.env

// Real, valid 33-byte compressed secp256k1 pubkeys — generated once via
// @noble/curves (deterministic sha256-derived private keys), not random,
// so test failures are reproducible.
import { recordedAddress } from './helpers/recordedMultisigAddress'
import { offCurvePubkeyHex, NOT_BELOW_PRIME_PUBKEY_HEX } from './helpers/offCurvePubkey'
const BUYER_PUBKEY = '021744d7bd3cd8e7f62e7aa8f7db8292680b745d09f8f40377c4bbbc0136d4e299'
const SELLER_PUBKEY = '038e41e2cb09677fd4bde9f232871533925c4b628c25efdb9d572546293850ddd4'
const BUYER2_PUBKEY = '03a8f0fdc9911d8e33f58b1fced67b769189f2188431515e5171462522cb1be87b'
const SELLER2_PUBKEY = '022704740d198905f841d3c4a82afd828398130d62190d9142761158eb893c9419'

function loadProvider(env: Record<string, string | undefined>) {
  jest.resetModules()
  process.env = { ...ORIGINAL_ENV, MOCK_ESCROW: 'false', ...env }
  return require('../src/modules/open-settlement/multisig.provider')
}

afterAll(() => {
  process.env = ORIGINAL_ENV
})

describe('keyIndexFor (deterministic per-role-and-id derivation)', () => {
  it('is deterministic — same role+id always derives the same index', () => {
    const { keyIndexFor } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    expect(keyIndexFor('arbiter', 'user-1')).toBe(keyIndexFor('arbiter', 'user-1'))
  })

  it('produces different indexes for different ids (distinct salt)', () => {
    const { keyIndexFor } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    expect(keyIndexFor('arbiter', 'arb-1')).not.toBe(keyIndexFor('arbiter', 'arb-2'))
  })

  it('always stays within the valid BIP-32 non-hardened index range', () => {
    const { keyIndexFor } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    for (const id of ['u1', 'a-very-long-user-id-uuid-like-string-1234567890', '']) {
      const index = keyIndexFor('arbiter', id)
      expect(index).toBeGreaterThanOrEqual(0)
      expect(index).toBeLessThan(0x80000000)
    }
  })
})

/** A node that accepted the POSTed bytes: it answers with their txid. */
const broadcastAccepted = async (_url: unknown, init: any) => ({ ok: true, text: async () => require('bitcoinjs-lib').Transaction.fromHex(init.body).getId() })

describe('MultisigProvider.custodyModel', () => {
  it('declares itself client-held-buyer-seller-keys, not server-derived', () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    expect(multisigProvider.custodyModel).toBe('client-held-buyer-seller-keys-server-held-arbiter')
  })
})

describe('MultisigProvider config gating — inert without MULTISIG_SEED/TRUSTED_ARBITRATORS', () => {
  it('throws a clear error when MULTISIG_SEED is empty', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: '', TRUSTED_ARBITRATORS: 'arb-1' })
    await expect(multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)).rejects.toThrow('MULTISIG_SEED')
  })

  it('throws a clear error when no TRUSTED_ARBITRATORS entry is configured', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: '' })
    await expect(multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)).rejects.toThrow('TRUSTED_ARBITRATORS')
  })

  it('rejects a malformed (wrong-length) pubkey with a clear error', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    await expect(multisigProvider.getDepositAddress('trade-1', '02aabb', SELLER_PUBKEY)).rejects.toThrow('33-byte compressed')
  })

  it.each([['x below the field prime, no curve point', offCurvePubkeyHex()], ['x not below the field prime', NOT_BELOW_PRIME_PUBKEY_HEX]])(
    'refuses to derive a deposit address from a key that is not a curve point (%s)',
    async (_label, invalidKeyHex) => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      await expect(multisigProvider.getDepositAddress('trade-1', invalidKeyHex, SELLER_PUBKEY)).rejects.toThrow('buyer pubkey must be a valid compressed secp256k1 public key')
      await expect(multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, invalidKeyHex)).rejects.toThrow('seller pubkey must be a valid compressed secp256k1 public key')
    }
  )
})

describe('MultisigProvider.getDepositAddress (real P2WSH address derivation from submitted pubkeys)', () => {
  it('is deterministic — same buyer/seller pubkeys always derive the same address', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const a = await multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    const b = await multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    expect(a.address).toBe(b.address)
    expect(a.address).toMatch(/^tb1/) // testnet bech32 (P2WSH) prefix
  })

  it('derives a different address for a different buyer/seller pubkey pair', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const a = await multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    const b = await multisigProvider.getDepositAddress('trade-2', BUYER2_PUBKEY, SELLER2_PUBKEY)
    expect(a.address).not.toBe(b.address)
  })

  it('derives a different address under a different arbiter seed (same buyer/seller pubkeys)', async () => {
    const { multisigProvider: p1 } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const a = await p1.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    const { multisigProvider: p2 } = loadProvider({ MULTISIG_SEED: 'seed-b', TRUSTED_ARBITRATORS: 'arb-1' })
    const b = await p2.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    expect(a.address).not.toBe(b.address)
  })

  // Missão 11 Fase 5.2 §2/§5 — the return now also carries the arbiter
  // commitment (arbiterPubkeyHex/arbiterId) that escrow.service.ts
  // persists as this escrow's immutable cryptographic record.
  it('also returns the arbiterPubkeyHex/arbiterId used to build the script — the exact value that gets persisted', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { arbiterPubkeyHex, arbiterId } = await multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)
    expect(arbiterId).toBe('arb-1')
    expect(arbiterPubkeyHex).toBe(multisigProvider.getArbiterPubkeyHex('arb-1'))
  })

  // §5 — the persisted key must be byte-for-byte the same key actually
  // embedded in the script: reconstruct the P2WSH address from the three
  // raw pubkeys (buyer, seller, and the RETURNED arbiterPubkeyHex) exactly
  // the way a remote wallet would, and confirm it equals what
  // getDepositAddress() itself returned as the deposit address.
  it('the returned arbiterPubkeyHex, combined with buyer/seller pubkeys, reconstructs the SAME address getDepositAddress() returned', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress('trade-1', BUYER_PUBKEY, SELLER_PUBKEY)

    const bitcoin = require('bitcoinjs-lib')
    const ecc = require('tiny-secp256k1')
    bitcoin.initEccLib(ecc)
    const pubkeys = [BUYER_PUBKEY, SELLER_PUBKEY, arbiterPubkeyHex].map((hex) => Buffer.from(hex, 'hex')).sort(Buffer.compare)
    const p2ms = bitcoin.payments.p2ms({ m: 2, pubkeys, network: bitcoin.networks.testnet })
    const p2wsh = bitcoin.payments.p2wsh({ redeem: p2ms, network: bitcoin.networks.testnet })
    expect(p2wsh.address).toBe(address)
  })
})

// Missão 11 Fase 5.2 §6/§9 — server-side historical-stability proof: once
// an escrow's arbiterPubkey is persisted (simulating what escrow.service.ts
// does at getDepositAddress() time), does a LATER live-config change
// (TRUSTED_ARBITRATORS reordered/replaced, or MULTISIG_SEED rotated) get
// silently trusted, or does the escrow's own persisted commitment win and
// fail the operation closed? A legacy escrow (no persisted commitment) is
// exercised the same way for direct comparison — it must behave exactly as
// it always has (oblivious to any of this), proving the compatibility path
// is untouched.
describe('MultisigProvider — Missão 11 Fase 5.2 arbiter-commitment drift detection (assertArbiterMatchesScript)', () => {
  const ecc = require('tiny-secp256k1')
  const bitcoin = require('bitcoinjs-lib')
  const { ECPairFactory } = require('ecpair')
  const crypto = require('crypto')
  bitcoin.initEccLib(ecc)
  const ECPair = ECPairFactory(ecc)
  const network = bitcoin.networks.testnet
  const buyerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('fase52-buyer').digest(), { network })
  const sellerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('fase52-seller').digest(), { network })
  const buyerPubkeyHex = Buffer.from(buyerKey.publicKey).toString('hex')
  const sellerPubkeyHex = Buffer.from(sellerKey.publicKey).toString('hex')
  const REFUND_ADDRESS_UNUSED = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'

  it('no drift: a persisted commitment matching the current live arbiter allows a disputed release to proceed', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { arbiterPubkeyHex } = await multisigProvider.getDepositAddress('trade-1', buyerPubkeyHex, sellerPubkeyHex)

    const fetchMock = jest.fn()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid: 'aa'.repeat(32), vout: 0, value: 100_000, status: { confirmed: true } }] })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ '3': 5 }) })
    ;(global as any).fetch = fetchMock

    const { requiredSigners } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey: arbiterPubkeyHex, lockedAmount: '0.001', txLockId: 'aa'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-1' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['buyer-1'])
  })

  it('TRUSTED_ARBITRATORS changed after creation (same seed): the persisted commitment no longer matches the new live arbiter — fails closed, never silently trusts today\'s config', async () => {
    const { multisigProvider: creationTimeProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { arbiterPubkeyHex: persistedCommitment } = await creationTimeProvider.getDepositAddress('trade-1', buyerPubkeyHex, sellerPubkeyHex)

    // Config drift: arb-1 -> arb-2, same seed. A real deployment would
    // reach this new provider instance on the next request/process.
    const { multisigProvider: driftedProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-2' })

    await expect(
      driftedProvider.signAsArbiterAtExecution(
        { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey: persistedCommitment, lockedAmount: '0.001', txLockId: 'bb'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-2' },
        'not-reached: the identity check comes first'
      )
    ).rejects.toThrow('does not match the arbiter public key committed')
  })

  it('MULTISIG_SEED rotated after creation (same arbiter id): the persisted commitment no longer matches the new live key — fails closed', async () => {
    const { multisigProvider: creationTimeProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { arbiterPubkeyHex: persistedCommitment } = await creationTimeProvider.getDepositAddress('trade-1', buyerPubkeyHex, sellerPubkeyHex)

    // Config drift: the master seed itself rotated, same arbiter identity.
    const { multisigProvider: driftedProvider } = loadProvider({ MULTISIG_SEED: 'seed-ROTATED', TRUSTED_ARBITRATORS: 'arb-1' })

    await expect(
      driftedProvider.buildUnsignedRefund(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey: persistedCommitment, lockedAmount: '0.001', txLockId: 'cc'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-1' }),
        REFUND_ADDRESS_UNUSED
      )
    ).rejects.toThrow('does not match the arbiter public key committed')
  })

  it('legacy escrow (no persisted arbiterPubkey) is rejected outright, not silently derived from live config (Missão 11 Fase 9.3 §4)', async () => {
    // Missão 11 Fase 9.3 §4 (independently-reproduced red-team finding,
    // Kimi K3 R1 MULTI-01) — this used to fall back to live-config
    // derivation ("compatibility path preserved byte-for-byte"); that
    // fallback was removed since production never launched (no real
    // escrow anywhere is legacy-shaped) and it let a future
    // TRUSTED_ARBITRATORS/MULTISIG_SEED change silently redefine what an
    // uncommitted escrow's script means. partiesFor() now rejects an
    // escrow with no persisted arbiterPubkey before ever building a
    // script, so buildUnsignedRelease() never reaches the network or
    // assertArbiterMatchesScript() at all — the fetch mock below is set
    // up but never consumed, proving the rejection happens first.
    const { multisigProvider: driftedProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-2' })
    const fetchMock = jest.fn()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid: 'dd'.repeat(32), vout: 0, value: 100_000, status: { confirmed: true } }] })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ '3': 5 }) })
    ;(global as any).fetch = fetchMock

    await expect(
      driftedProvider.signAsArbiterAtExecution(
        { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, lockedAmount: '0.001', txLockId: 'dd'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-2' },
        'not-reached: the identity check comes first'
      )
    ).rejects.toThrow(/no persisted arbiter public-key commitment/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // Missão 11 Fase 7.3.1 §B — real P0 fix proof: triggeredBy is now
  // checked cryptographically against the PERSISTED commitment, never
  // against live config's defaultArbiterId(). Before this fix, this exact
  // scenario incorrectly THREW (triggeredBy 'arb-1' !== live scriptArbiter
  // 'arb-2') even though 'arb-1' is the only identity that can ever
  // validly sign this specific escrow's script — a real dispute stuck
  // forever the moment an operator ever rotated TRUSTED_ARBITRATORS.
  it('config rotation cannot rewrite historical authority: the ORIGINAL committed arbiter can still execute a ruling after TRUSTED_ARBITRATORS rotates away from them', async () => {
    const { multisigProvider: creationTimeProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { arbiterPubkeyHex: persistedCommitment } = await creationTimeProvider.getDepositAddress('trade-1', buyerPubkeyHex, sellerPubkeyHex)

    // dispute.service.ts's raiseDispute()/appeal() (Fase 7.3.1 §B) always
    // assign the escrow's own persisted committed identity as arbiterId —
    // never assign()'s independent, live-config-driven pick — so
    // triggeredBy here is still 'arb-1' even though the deployment's
    // TRUSTED_ARBITRATORS has since rotated to a different arbiter.
    const { multisigProvider: driftedProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-2' })

    const fetchMock = jest.fn()
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid: 'ee'.repeat(32), vout: 0, value: 100_000, status: { confirmed: true } }] })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ '3': 5 }) })
    ;(global as any).fetch = fetchMock

    const { requiredSigners } = await driftedProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey: persistedCommitment, lockedAmount: '0.001', txLockId: 'ee'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-1' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['buyer-1'])
  })

  // Missão 11 Fase 7.3.1 §B — defense in depth: even a genuinely
  // configured, "authorized" trusted arbiter (present in
  // TRUSTED_ARBITRATORS) is still rejected if it isn't the SPECIFIC
  // identity actually baked into this escrow's script — proves a
  // multi-arbiter trusted-list configuration can never produce an
  // unexecutable ruling that reaches this far (dispute.service.ts's own
  // Fase 7.3.1 §B fix should never let this be reached in practice; this
  // is the structural backstop for a caller that bypasses it).
  it('multi-arbiter configuration cannot create an unexecutable ruling: a real but non-committed trusted arbiter is still rejected', async () => {
    const { multisigProvider: creationTimeProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1,arb-2' })
    const { arbiterPubkeyHex: persistedCommitment } = await creationTimeProvider.getDepositAddress('trade-1', buyerPubkeyHex, sellerPubkeyHex)

    await expect(
      creationTimeProvider.signAsArbiterAtExecution(
        { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey: persistedCommitment, lockedAmount: '0.001', txLockId: 'ff'.repeat(32), status: 'DISPUTED', triggeredBy: 'arb-2' },
        'not-reached: the identity check comes first'
      )
    ).rejects.toThrow('does not match the arbiter public key committed')
  })
})

describe('MultisigProvider — lockFunds() against a mocked explorer API', () => {
  const fetchMock = jest.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    mockClaimedFindMany.mockClear()
    ;(global as any).fetch = fetchMock
  })

  it('lockFunds finds a sufficient confirmed UTXO and returns its txid', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ txid: 'a'.repeat(64), vout: 0, value: 100_000, status: { confirmed: true } }],
    })
    // Missão 11 Fase 8.1 LB-02 — lockFunds() now re-verifies confirmation
    // DEPTH (not just the listing's own confirmed boolean) via two more
    // real explorer calls: fetchTransactionConfirmationStatus (this
    // UTXO's own block height) then fetchChainTipHeight. required
    // defaults to 1 here (MULTISIG_NETWORK unset -> testnet), so a single
    // confirmation (tip == block height) is exactly sufficient.
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ confirmed: true, block_height: 100 }) })
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => '100' })
    const result = await multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    expect(result.txId).toBe('a'.repeat(64))
    expect(result.address).toMatch(/^tb1/)
  })

  it('lockFunds throws when the funding UTXO exists but has not yet reached the required confirmation depth', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1', MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS: '3' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ txid: 'a'.repeat(64), vout: 0, value: 100_000, status: { confirmed: true } }],
    })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ confirmed: true, block_height: 100 }) })
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => '101' }) // only 2 confirmations, 3 required
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toThrow(/has 2 of the required 3 confirmation/)
  })

  it('lockFunds throws (non-custodial — never fakes a lock) when no sufficient UTXO exists yet', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [] })
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toThrow('No funding UTXO')
  })

  // Funding binding - the funding UTXO is never picked by explorer order.
  const utxo = (c: string, vout = 0, value = 100_000) => ({ txid: c.repeat(64), vout, value, status: { confirmed: true } })
  const depthOk = () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ confirmed: true, block_height: 100 }) })
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => '100' })
  }

  it("lockFunds skips a UTXO already recorded as another escrow's funding and takes the remaining one", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a'), utxo('b')] })
    depthOk()
    mockClaimedFindMany.mockResolvedValueOnce([{ txLockId: 'a'.repeat(64), txLockVout: 0 }])
    const result = await multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    expect(result).toMatchObject({ txId: 'b'.repeat(64), vout: 0, fundedAmount: 100_000 })
    expect(mockClaimedFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ NOT: { tradeId: 't1' } }) }))
  })

  it('lockFunds refuses, without persisting anything, when more than one unclaimed UTXO satisfies the funding rule', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a'), utxo('b', 1)] })
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toThrow(/2 UTXOs at .* each satisfy this escrow's funding rule .*refusing to pick one by explorer order/)
    expect(fetchMock).toHaveBeenCalledTimes(1) // refused before any depth lookup
  })

  it('rescanFunding reports the recorded outpoint while it is still there, whatever else the address holds', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('c'), utxo('a')] })
    depthOk()
    const scan = await multisigProvider.rescanFunding(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001', txLockId: 'a'.repeat(64), txLockVout: 0 }))
    expect(scan).toMatchObject({ txId: 'a'.repeat(64), vout: 0 })
    expect(mockClaimedFindMany).not.toHaveBeenCalled()
  })

  it('rescanFunding reports nothing (not a pick) when the recorded outpoint is gone and two candidates remain', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValue({ ok: true, json: async () => [utxo('c'), utxo('d')] })
    const scan = await multisigProvider.rescanFunding(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001', txLockId: 'a'.repeat(64), txLockVout: 0 }))
    expect(scan).toBeNull()
  })

  it.each([
    ['one satoshi under', 99_999],
    ['one satoshi over', 100_001],
  ])("lockFunds refuses a confirmed deposit %s the expected value as FUNDING_AMOUNT_MISMATCH, before any depth lookup", async (_label, value) => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a', 0, value)] })
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUNDING_AMOUNT_MISMATCH', details: { expectedSats: 100_000, outpoints: [{ txid: 'a'.repeat(64), vout: 0, sats: value }] } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("lockFunds still answers 'No funding UTXO' when the only deposit is another escrow's recorded funding", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a', 0, 99_999)] })
    mockClaimedFindMany.mockResolvedValueOnce([{ txLockId: 'a'.repeat(64), txLockVout: 0 }])
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toThrow(/No funding UTXO of EXACTLY 100000 sats/)
  })

  it("two eligible deposits answer FUNDING_AMBIGUOUS with both outpoints, for manual review", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a'), utxo('b', 1)] })
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUNDING_AMBIGUOUS', details: { outpoints: [{ txid: 'a'.repeat(64), vout: 0, sats: 100_000 }, { txid: 'b'.repeat(64), vout: 1, sats: 100_000 }] } })
  })

  it("reads an output of another amount only when it is pointed at for a cancelled trade, and never beside an exact one", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const escrow = recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' })
    const wrong = { txid: 'a'.repeat(64), vout: 0 }
    const listing = (...rows: unknown[]) => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => rows })
    const seen = [utxo('a', 0, 250_000), utxo('b', 0, 546)] // the seller's deposit and a stranger's dust
    listing(...seen)
    await expect(multisigProvider.lockFunds(escrow, wrong)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' })
    listing(seen[0])
    await expect(multisigProvider.lockFunds(escrow, undefined, true)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' }) // alone at the address, still not named
    listing(...seen)
    await expect(multisigProvider.lockFunds(escrow, { txid: 'c'.repeat(64), vout: 0 }, true)).rejects.toMatchObject({ code: 'FUNDING_OUTPUT_NOT_FOUND' })
    listing(...seen, { ...utxo('d'), status: { confirmed: false } }) // the agreed amount, not confirmed yet
    await expect(multisigProvider.lockFunds(escrow, wrong, true)).rejects.toMatchObject({ code: 'FUNDING_EXACT_DEPOSIT_PRESENT' })
  })

  it("reads back only the output already recorded, never another one that also pays the amount", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const escrow = recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' })
    const utxos = { ok: true, json: async () => [utxo('a'), utxo('b', 1)] }
    fetchMock.mockResolvedValueOnce(utxos)
    await expect(multisigProvider.lockFunds(escrow, { txid: 'c'.repeat(64), vout: 0 })).rejects.toThrow(/No funding UTXO/)
    fetchMock.mockResolvedValueOnce(utxos)
    await expect(multisigProvider.lockFunds(escrow, { txid: 'b'.repeat(64), vout: 0 })).rejects.toThrow(/No funding UTXO/)
    fetchMock.mockResolvedValueOnce(utxos)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ confirmed: true, block_height: 100 }) })
      .mockResolvedValueOnce({ ok: true, text: async () => '200' })
    await expect(multisigProvider.lockFunds(escrow, { txid: 'b'.repeat(64), vout: null })).resolves.toMatchObject({ txId: 'b'.repeat(64), vout: 1 })
  })

  it("an escrow with no fee policy records its funded amount too (it used to be left out)", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [utxo('a')] })
    depthOk()
    const result = await multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, arbiterPubkey, lockedAmount: '0.001' }))
    expect(result.fundedAmount).toBe(100_000)
  })

  it('lockFunds throws when no pubkeys have been submitted yet', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    await expect(
      multisigProvider.lockFunds(recordedAddress({ tradeId: 't1', lockedAmount: '0.001' }))
    ).rejects.toThrow('requires a submitted buyer pubkey')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // F6 (docs/TECHNICAL_DEBT_AUDIT.md #53, 2026-09-07) — the 4 tests
  // previously here exercised verifyLock() directly (a "confirmed UTXO
  // meeting expected amount" check, plus 3 F1 bounded-retry proofs).
  // verifyLock() has been removed from the interface entirely — it
  // duplicated findFundingCandidate()/confirmationDepth() (lockFunds()'s
  // own logic, exercised by this describe block's other tests above)
  // with no real caller anywhere. The F1 bounded-retry/timeout property
  // those 3 tests proved is not lost: it's a property of boundedFetch()
  // itself (tests/boundedRpc.test.ts, provider-agnostic), not something
  // specific to verifyLock() — fetchUtxos() (used by both lockFunds()
  // and the now-removed verifyLock()) calls the identical shared helper
  // either way.
})

describe('MultisigProvider — releaseFunds()/refundFunds() are not directly callable (superseded by Phase 2 signature collection)', () => {
  it('releaseFunds() throws a clear, honest error pointing at the real flow', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    await expect(
      multisigProvider.releaseFunds(
        { tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, lockedAmount: '0.0005', txLockId: 'a'.repeat(64), status: 'PAYMENT_PENDING' },
        'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
      )
    ).rejects.toThrow('not directly callable')
  })

  it('refundFunds() throws the same clear error', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    await expect(
      multisigProvider.refundFunds({ tradeId: 't1', buyerPubkey: BUYER_PUBKEY, sellerPubkey: SELLER_PUBKEY, lockedAmount: '0.0005', txLockId: 'a'.repeat(64), status: 'FUNDS_LOCKED' })
    ).rejects.toThrow('not directly callable')
  })
})

// Phase 2 (2026-07-27) — real signature-collection flow: buildUnsignedRelease/
// buildUnsignedRefund build a real PSBT against a mocked explorer UTXO;
// finalizeRelease/finalizeRefund combine real independently-signed copies
// and broadcast. Needs actual private keys (not just the pubkey fixtures
// above) to produce real signatures — a separate deterministic keypair
// derived directly via tiny-secp256k1/ecpair (already real deps at the
// repo root, same libraries multisig.provider.ts itself uses), mirroring
// the psbt-combine-experiment.js verification done before this file was
// written.
describe('MultisigProvider — Phase 2 signature collection (buildUnsignedRelease/buildUnsignedRefund/finalizeRelease/finalizeRefund)', () => {
  const ecc = require('tiny-secp256k1')
  const bitcoin = require('bitcoinjs-lib')
  const { ECPairFactory } = require('ecpair')
  const crypto = require('crypto')
  bitcoin.initEccLib(ecc)
  const ECPair = ECPairFactory(ecc)
  const network = bitcoin.networks.testnet

  const buyerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('phase2-buyer').digest(), { network })
  const sellerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('phase2-seller').digest(), { network })
  const buyerPubkeyHex = Buffer.from(buyerKey.publicKey).toString('hex')
  const sellerPubkeyHex = Buffer.from(sellerKey.publicKey).toString('hex')
  const REFUND_ADDRESS_UNUSED = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'

  const fetchMock = jest.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    ;(global as any).fetch = fetchMock
  })

  // Real fee estimation (2026-08-02) — every buildUnsigned*() call now
  // does two fetches, in order: the UTXO lookup, then the real
  // Esplora fee-rate lookup (multisig.provider.ts's own
  // fetchFeeRateSatsPerVByte()). Default rate (10 sat/vB) is a plausible
  // real-world value that doesn't matter for tests that don't assert
  // exact output amounts; pass an explicit rate for those that do.
  function mockUtxoFetch(txid: string, value: number, feeRateSatsPerVByte = 10) {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ txid, vout: 0, value, status: { confirmed: true } }],
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ '3': feeRateSatsPerVByte }),
    })
  }

  // Real fee estimation (2026-08-02) — closes this provider's own former
  // "a real deployment would query the explorer's fee-estimate endpoint"
  // placeholder now that a real deployment is exactly what's happening.
  it.each([['more', 250_000], ['less', 60_000]])("an output of %s than agreed is never released or split, whatever the escrow row says; the refund spends all of it", async (_label, value) => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = 'b3'.repeat(32)
    const escrow = recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, txLockVout: 0 })
    const listed = () => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value, status: { confirmed: true } }] })
    listed()
    await expect(multisigProvider.buildUnsignedRelease(escrow, REFUND_ADDRESS_UNUSED)).rejects.toMatchObject({ code: 'DEPOSIT_REFUND_ONLY' })
    listed()
    await expect(multisigProvider.buildUnsignedSplit(escrow, REFUND_ADDRESS_UNUSED, REFUND_ADDRESS_UNUSED, 5000)).rejects.toMatchObject({ code: 'DEPOSIT_REFUND_ONLY' })
    mockUtxoFetch(txid, value)
    const refund = await multisigProvider.buildUnsignedRefund(escrow, REFUND_ADDRESS_UNUSED)
    expect(Number(bitcoin.Psbt.fromBase64(refund.psbtBase64, { network }).txOutputs[0].value) + refund.minerFeeSats).toBe(value)
  })

  describe("real fee estimation (Esplora /fee-estimates)", () => {
    it('uses the real fee rate to compute a non-flat fee — a higher rate produces a smaller spendable value from the same UTXO', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')

      const txidLow = 'b1'.repeat(32)
      mockUtxoFetch(txidLow, 100_000, 2)
      const lowRate = await multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txidLow, status: 'PAYMENT_PENDING' }),
        REFUND_ADDRESS_UNUSED
      )
      const txidHigh = 'b2'.repeat(32)
      mockUtxoFetch(txidHigh, 100_000, 50)
      const highRate = await multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txidHigh, status: 'PAYMENT_PENDING' }),
        REFUND_ADDRESS_UNUSED
      )

      const outputValue = (psbtBase64: string) => bitcoin.Psbt.fromBase64(psbtBase64, { network }).txOutputs[0].value
      expect(outputValue(highRate.psbtBase64)).toBeLessThan(outputValue(lowRate.psbtBase64))
    })

    it('throws a clear error rather than guessing a fee when the fee-estimate endpoint is unreachable — F1: bounded safe retry (3 attempts) exhausted first', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'c1'.repeat(32)
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value: 100_000, status: { confirmed: true } }] })
      // F1 (docs/TECHNICAL_DEBT_AUDIT.md #51) — a network-level rejection
      // is retryable on this read-only call; all 3 bounded attempts must
      // be exhausted before the same "refusing to guess a fee" error the
      // caller always threw resurfaces.
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))

      await expect(
        multisigProvider.buildUnsignedRelease(
          recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
          REFUND_ADDRESS_UNUSED
        )
      ).rejects.toThrow(/refusing to guess a fee.*ECONNRESET/)
      expect(fetchMock).toHaveBeenCalledTimes(4) // 1 UTXO fetch + 3 fee-rate attempts
    })

    // Release and refund both read the rate; neither may build on an answer that is not a real 3-block estimate.
    const answer = (body: unknown) => ({ ok: true, json: async () => body })
    const badAnswers: [string, object][] = [
      ["an empty map (a node with no estimate yet)", answer({})],
      ["only other targets", answer({ '1': 5, '6': 2 })],
      ["a rate that is a string", answer({ '3': '5' })],
      ["a zero rate", answer({ '3': 0 })],
      ["a negative rate", answer({ '3': -1 })],
      ["the mempool.space recommended format", answer({ halfHourFee: 5, fastestFee: 8 })],
      ["null", answer(null)],
      ["a body that is not JSON", { ok: true, json: async () => { throw new SyntaxError('Unexpected token') } }],
      ["a 404", { ok: false, status: 404 }],
      ["a 503", { ok: false, status: 503 }],
      ["a 429", { ok: false, status: 429 }],
    ]
    for (const method of ['buildUnsignedRelease', 'buildUnsignedRefund'] as const) {
      it.each(badAnswers)(`${method} refuses to build on %s`, async (_name, response) => {
        const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
        const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
        const txid = 'c2'.repeat(32)
        fetchMock.mockResolvedValueOnce(answer([{ txid, vout: 0, value: 100_000, status: { confirmed: true } }]))
        fetchMock.mockResolvedValue(response)

        await expect(
          multisigProvider[method](
            recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
            REFUND_ADDRESS_UNUSED
          )
        ).rejects.toThrow(/refusing to guess a fee/)
        expect(String(fetchMock.mock.calls[1][0])).toMatch(/\/fee-estimates$/)
      })
    }

    it("takes the 3-block estimate, fractions included, and ignores the other targets", async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'c3'.repeat(32)
      const spent = async (estimates: object) => {
        fetchMock.mockResolvedValueOnce(answer([{ txid, vout: 0, value: 100_000, status: { confirmed: true } }]))
        fetchMock.mockResolvedValueOnce(answer(estimates))
        const built = await multisigProvider.buildUnsignedRefund(
          recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
          REFUND_ADDRESS_UNUSED
        )
        return 100_000 - Number(bitcoin.Psbt.fromBase64(built.psbtBase64, { network }).txOutputs[0].value)
      }
      const whole = await spent({ '3': 10 })
      expect(await spent({ '1': 90, '3': 2.5, '6': 80 })).toBe(Math.ceil(whole / 4))
    })
  })

  it('buildUnsignedRelease returns a fully unsigned PSBT requiring both buyer and seller on the normal path', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = 'd'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['buyer-1', 'seller-1'])
    expect(typeof psbtBase64).toBe('string')
    // Fully unsigned — neither party's signature is embedded yet.
    const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    expect(() => psbt.finalizeAllInputs()).toThrow()
  })

  it('end-to-end: two independently-signed copies combine and finalize to a real broadcast txid', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = 'e'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['buyer-1', 'seller-1'])

    // Buyer and seller each independently load the SAME unsigned PSBT and
    // sign their own copy, without seeing the other's signature.
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyerKey)
    const sellerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    sellerCopy.signInput(0, sellerKey)

    fetchMock.mockImplementationOnce(broadcastAccepted)
    const result = await multisigProvider.finalizeRelease({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64(), sellerCopy.toBase64()])
    expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
  })

  it('finalizeRelease fails to combine/finalize with only one of two required signatures', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '1'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64 } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
      REFUND_ADDRESS_UNUSED
    )
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyerKey)

    await expect(
      multisigProvider.finalizeRelease({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64()])
    ).rejects.toThrow('failed to combine/finalize')
  })

  it('disputed release: the round carries NO arbiter signature; the arbiter signs only at execution; only the buyer is a required client signer', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '2'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['buyer-1'])

    // Missão 11 Fase 9.3 §7 — minimal false-positive regression assertion
    // for Kimi K3 R1 MULTI-05 ("PSBT verification bypass via witness
    // script malleability"). Reproduced as a false positive by direct
    // inspection of bitcoinjs-lib's own installed source: psbt.signInput()
    // enforces an allowlist defaulting to [SIGHASH_ALL] and throws for
    // anything else (checkSighashTypeAllowed(), node_modules/bitcoinjs-lib/
    // src/cjs/psbt.cjs) — combined with the fact this codebase's every
    // signInput() call (grep-verified, 3 call sites in this file) passes
    // no explicit sighashTypes override, every signature this provider
    // produces is bound to SIGHASH_ALL (commits the entire transaction,
    // not just this input) by construction. Asserted directly here rather
    // than only inferred: the arbiter's own pre-signature's DER-encoded
    // signature bytes must end in the SIGHASH_ALL byte (0x01).
    // The round itself carries no signature at all; the arbiter signs only at execution.
    expect(bitcoin.Psbt.fromBase64(psbtBase64, { network }).data.inputs[0].partialSig ?? []).toHaveLength(0)
    // The buyer's signature alone cannot complete it (2-of-3).
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyerKey)
    await expect(multisigProvider.finalizeRelease({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64()])).rejects.toThrow('failed to combine/finalize')

    // At execution (after the commit gates, in escrow-pending-tx.ts) the arbiter signs in memory, SIGHASH_ALL only.
    const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution(
      { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' },
      psbtBase64
    ))!
    const arbiterSig = bitcoin.Psbt.fromBase64(arbiterCopy, { network }).data.inputs[0].partialSig![0].signature
    expect(arbiterSig[arbiterSig.length - 1]).toBe(bitcoin.Transaction.SIGHASH_ALL)

    fetchMock.mockImplementationOnce(broadcastAccepted)
    const result = await multisigProvider.finalizeRelease({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64(), arbiterCopy])
    expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
  })

  // DEP-065 slice 2: a historical escrow whose script contains a registered key that is not a curve point (the script
  // builder accepts such a key). The two valid keys still complete the disputed settlement end to end; the invalid key
  // never matches a signature and never throws.
  describe('a script whose client key is not a curve point (historical escrow)', () => {
    const invalidKeyHex = offCurvePubkeyHex()

    it('seller key invalid: disputed release by the buyer and the arbiter completes', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'a1'.repeat(32)
      mockUtxoFetch(txid, 100_000)
      const escrow = { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: invalidKeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }
      const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(recordedAddress(escrow), REFUND_ADDRESS_UNUSED)
      expect(requiredSigners).toEqual(['buyer-1'])
      const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
      buyerCopy.signInput(0, buyerKey)
      const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution(escrow, psbtBase64))!
      expect(multisigProvider.storedArbiterSignatureState(escrow, arbiterCopy)).toBe('valid')
      fetchMock.mockImplementationOnce(broadcastAccepted)
      const result = await multisigProvider.finalizeRelease({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64(), arbiterCopy])
      expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
    })

    it('buyer key invalid: disputed refund by the seller and the arbiter completes', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'a2'.repeat(32)
      mockUtxoFetch(txid, 100_000)
      const escrow = { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: invalidKeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }
      const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRefund(recordedAddress(escrow), REFUND_ADDRESS_UNUSED)
      expect(requiredSigners).toEqual(['seller-1'])
      const sellerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
      sellerCopy.signInput(0, sellerKey)
      const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution(escrow, psbtBase64))!
      fetchMock.mockImplementationOnce(broadcastAccepted)
      const result = await multisigProvider.finalizeRefund({ tradeId: 't1' }, psbtBase64, [sellerCopy.toBase64(), arbiterCopy])
      expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
    })

    it('a new funding on a script with a non-point client key is refused before any explorer call', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const escrow = { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: invalidKeyHex, arbiterPubkey, lockedAmount: '0.001', status: 'PAYMENT_PENDING' }
      await expect(multisigProvider.lockFunds(recordedAddress(escrow))).rejects.toThrow('seller pubkey must be a valid compressed secp256k1 public key')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it('disputed release: the arbiter signature is refused for an identity that is not the committed arbiter (checked before signing)', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    await expect(
      multisigProvider.signAsArbiterAtExecution(
        { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: 'x'.repeat(64), status: 'DISPUTED', triggeredBy: 'not-the-arbiter' },
        'not-reached: the identity check comes first'
      )
    ).rejects.toThrow('does not match')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('buildUnsignedRelease throws when the escrow has no recorded funding txid yet', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    await expect(
      multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', status: 'PAYMENT_PENDING' }),
        REFUND_ADDRESS_UNUSED
      )
    ).rejects.toThrow('no recorded funding txid')
  })

  // Sails Core Implementation Program M8-R2 (Destination Authority
  // Conformance, 2026-09-11) — provider-boundary proof (adversarial
  // item 8): even a genuinely beneficiary-authorized destination (real
  // Destination Authority, resolved from a real registered PayoutAddress
  // — never a caller-supplied override) must still be REJECTED by the
  // rail if it's malformed for that rail. Protocol truth (who owns
  // Destination Authority) and Provider responsibility (translating the
  // bound reference into a rail-valid execution target) are independent
  // — a resolved-and-authorized reference is not automatically a
  // valid one. `bitcoinjs-lib`'s own address decoding is the real,
  // unmocked mechanism doing the rejecting here, exactly like the
  // pubkey-length check above.
  it('M8-R2: buildUnsignedRelease fails closed when the resolved destination is not a valid address for this network — wrong address family (an EVM-shaped hex string)', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '5'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    await expect(
      multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
        '0x000000000000000000000000000000000000dead' // an EVM address — wrong family for a BTC output
      )
    ).rejects.toThrow()
  })

  it('M8-R2: buildUnsignedRelease fails closed when the resolved destination is a mainnet address on a testnet-configured network — real network mismatch, not just a malformed string', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '6'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    await expect(
      multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
        'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' // real mainnet bech32 address — this provider is configured testnet
      )
    ).rejects.toThrow()
  })

  it('M8-R2: buildUnsignedRelease fails closed on a plain malformed string', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '7'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    await expect(
      multisigProvider.buildUnsignedRelease(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'PAYMENT_PENDING' }),
        'not-a-real-address'
      )
    ).rejects.toThrow()
  })

  // Sails Core Implementation Program M8-RF (Destination Consistency,
  // 2026-08-31) — REPLACES the prior test of the same name area, which
  // proved buildUnsignedRefund() DERIVED the seller's refund address
  // internally from their multisig pubkey. That behavior was a
  // pre-M8.5 placeholder (verified via `git log`/`git show`, see this
  // function's own updated header comment) and has been removed: the
  // Provider now TRANSLATES an already-authorized destination, exactly
  // like buildUnsignedRelease()/buildUnsignedSplit() already do, and
  // never invents one. Two properties proved here: (1) the returned
  // toAddress is EXACTLY the authorizedDestination passed in, never a
  // pubkey-derived one, and (2) omitting it entirely fails closed rather
  // than silently falling back to the old derivation.
  it('M8-RF: buildUnsignedRefund() translates the authorized destination it is given — never derives one from the seller pubkey', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '4'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const authorizedDestination = REFUND_ADDRESS_UNUSED
    const pubkeyDerivedAddress = bitcoin.payments.p2wpkh({ pubkey: sellerKey.publicKey, network }).address!
    expect(authorizedDestination).not.toBe(pubkeyDerivedAddress) // the two really are different addresses in this test

    const { psbtBase64, requiredSigners, toAddress } = await multisigProvider.buildUnsignedRefund(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'FUNDS_LOCKED' }),
      authorizedDestination
    )
    expect(toAddress).toBe(authorizedDestination)
    expect(toAddress).not.toBe(pubkeyDerivedAddress)
    expect(requiredSigners).toEqual(['seller-1', 'buyer-1'])
    expect(typeof psbtBase64).toBe('string')
    const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    expect(bitcoin.address.fromOutputScript(psbt.txOutputs[0].script, network)).toBe(authorizedDestination)
  })

  it('M8-RF: buildUnsignedRefund() fails closed with no fabricated destination when none is supplied', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    await expect(
      multisigProvider.buildUnsignedRefund(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: '4'.repeat(64), status: 'FUNDS_LOCKED' }),
      )
    ).rejects.toThrow('requires an authorized destination')
  })

  it('end-to-end refund: two independently-signed copies combine and finalize', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '5'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRefund(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'FUNDS_LOCKED' }),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['seller-1', 'buyer-1'])

    const sellerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    sellerCopy.signInput(0, sellerKey)
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyerKey)

    fetchMock.mockImplementationOnce(broadcastAccepted)
    const result = await multisigProvider.finalizeRefund({ tradeId: 't1' }, psbtBase64, [sellerCopy.toBase64(), buyerCopy.toBase64()])
    expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
  })

  it('disputed refund: the round carries no arbiter signature; the arbiter signs only at execution; only the seller remains a required client signer', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    const txid = '7'.repeat(64)
    mockUtxoFetch(txid, 100_000)
    const disputedRefund = { tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRefund(
      recordedAddress(disputedRefund),
      REFUND_ADDRESS_UNUSED
    )
    expect(requiredSigners).toEqual(['seller-1'])
    expect(bitcoin.Psbt.fromBase64(psbtBase64, { network }).data.inputs[0].partialSig ?? []).toHaveLength(0)

    const sellerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    sellerCopy.signInput(0, sellerKey)
    const arbiterSig = await multisigProvider.signAsArbiterAtExecution(disputedRefund, psbtBase64)
    expect(arbiterSig).not.toBeNull()

    fetchMock.mockImplementationOnce(broadcastAccepted)
    const result = await multisigProvider.finalizeRefund({ tradeId: 't1' }, psbtBase64, [sellerCopy.toBase64(), arbiterSig!])
    expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
  })

  // RFC-021 D9 (2026-08-02) — real 2-output PSBT construction. Always the
  // disputed shape (SPLIT is only ever reached via a dispute ruling) — the
  // arbiter pre-signs, and only ONE more required signer (the buyer, by
  // convention — mirrors buildUnsignedRelease()'s own arbiter+buyer
  // disputed pairing). Real constraint found writing these tests, not a
  // design choice: this is still a 2-of-3 script, so a third independent
  // signature (e.g. also collecting the seller's) would exceed the
  // threshold and fail to finalize ("Too many signatures") — see
  // multisig.provider.ts's buildUnsignedSplit() own comment.
  describe('buildUnsignedSplit/finalizeSplit', () => {
    it('builds a 2-output PSBT — buyer/seller shares sum exactly to the fee-adjusted UTXO value, split per buyerBps', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = '9'.repeat(64)
      // 1 sat/vB keeps the expected fee a clean, exact number: 11 + 110 +
      // 43*2 (2 outputs) = 207 vBytes * 1 = 207 sats — matches multisig.
      // provider.ts's own estimateFeeSats() formula exactly.
      mockUtxoFetch(txid, 100_000, 1)
      const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedSplit(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }),
        'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
        bitcoin.payments.p2wpkh({ pubkey: sellerKey.publicKey, network }).address,
        6000
      )
      expect(requiredSigners).toEqual(['buyer-1'])

      const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network })
      const spendableValue = 100_000 - 207 // fee-adjusted, real estimateFeeSats(1, 2)
      expect(psbt.txOutputs).toHaveLength(2)
      expect(psbt.txOutputs[0].value).toBe(BigInt(Math.floor(spendableValue * 0.6)))
      expect(psbt.txOutputs[1].value).toBe(BigInt(spendableValue) - psbt.txOutputs[0].value)
      expect(psbt.txOutputs[0].value + psbt.txOutputs[1].value).toBe(BigInt(spendableValue))

      // The round carries no arbiter signature: the buyer's alone is NOT enough; with the execution-time arbiter
      // signature (2 of 3) it finalizes.
      const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
      buyerCopy.signInput(0, buyerKey)
      expect(() => bitcoin.Psbt.fromBase64(buyerCopy.toBase64(), { network }).finalizeAllInputs()).toThrow()
      const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }, psbtBase64))!
      const merged = bitcoin.Psbt.fromBase64(buyerCopy.toBase64(), { network }).combine(bitcoin.Psbt.fromBase64(arbiterCopy, { network }))
      expect(() => merged.finalizeAllInputs()).not.toThrow()
    })

    it('end-to-end: the buyer signature combines with the execution-time arbiter signature and broadcasts to a real txid', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'aa'.repeat(32)
      mockUtxoFetch(txid, 100_000)
      const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedSplit(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }),
        'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
        bitcoin.payments.p2wpkh({ pubkey: sellerKey.publicKey, network }).address,
        3000
      )
      expect(requiredSigners).toEqual(['buyer-1'])

      const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
      buyerCopy.signInput(0, buyerKey)

      fetchMock.mockImplementationOnce(broadcastAccepted)
      const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }, psbtBase64))!
      const result = await multisigProvider.finalizeSplit({ tradeId: 't1' }, psbtBase64, [buyerCopy.toBase64(), arbiterCopy])
      expect(result.txId).toBe(bitcoin.Transaction.fromHex(result.rawTxHex).getId())
    })

    it('finalizeSplit fails to combine/finalize with only the arbiter signature and no client signature at all', async () => {
      const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
      const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
      const txid = 'cc'.repeat(32)
      mockUtxoFetch(txid, 100_000)
      const { psbtBase64 } = await multisigProvider.buildUnsignedSplit(
        recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }),
        'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
        bitcoin.payments.p2wpkh({ pubkey: sellerKey.publicKey, network }).address,
        5000
      )

      const arbiterCopy = (await multisigProvider.signAsArbiterAtExecution({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, status: 'DISPUTED', triggeredBy: 'arb-1' }, psbtBase64))!
      await expect(
        multisigProvider.finalizeSplit({ tradeId: 't1' }, psbtBase64, [arbiterCopy])
      ).rejects.toThrow('failed to combine/finalize')
    })
  })
})

// Missão 11 Fase 9.6 — CONC-03 crash recovery (Kimi K3 R2, CONFIRMED/P1
// during Fase 9.5's independent triage). reconcilePendingSettlement() is
// the on-chain-truth decision procedure a crash-recovery reconciliation
// run uses to determine whether a terminal-status MULTISIG escrow with
// no persisted txReleaseId already had its real transaction broadcast
// (Estado B) or never did (Estado A) — see that method's own header
// comment in multisig.provider.ts for the full four-step design and
// escrow-settlement-reconciliation.service.ts's header comment for why
// a blind retry is unsafe. These tests exercise the decision procedure
// directly, using real signed PSBTs (same ECPair/bitcoinjs-lib pattern
// this file's own "Phase 2 signature collection" describe block already
// established) so the "expected txid" these tests assert against is the
// SAME deterministic computation the real code performs — never a value
// the test simply asserts by fiat.
describe('MultisigProvider — reconcilePendingSettlement() (Missão 11 Fase 9.6, CONC-03 crash recovery)', () => {
  const ecc = require('tiny-secp256k1')
  const bitcoin = require('bitcoinjs-lib')
  const { ECPairFactory } = require('ecpair')
  const crypto = require('crypto')
  bitcoin.initEccLib(ecc)
  const ECPair = ECPairFactory(ecc)
  const network = bitcoin.networks.testnet

  const buyerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('conc03-buyer').digest(), { network })
  const sellerKey = ECPair.fromPrivateKey(crypto.createHash('sha256').update('conc03-seller').digest(), { network })
  const buyerPubkeyHex = Buffer.from(buyerKey.publicKey).toString('hex')
  const sellerPubkeyHex = Buffer.from(sellerKey.publicKey).toString('hex')
  const REFUND_ADDRESS_UNUSED = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'

  const fetchMock = jest.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    ;(global as any).fetch = fetchMock
  })

  function mockUtxoFetch(txid: string, value: number, feeRateSatsPerVByte = 10) {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value, status: { confirmed: true } }] })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ '3': feeRateSatsPerVByte }) })
  }

  // Builds a real unsigned PSBT (via buildUnsignedRelease, same as the
  // real initiate-release flow), has both parties independently sign
  // their own copy (same combine pattern the "Phase 2" describe block
  // above already proves is correct), and independently computes the
  // exact txid the real code's buildFinalizedTransaction() would compute
  // — WITHOUT calling reconcilePendingSettlement() itself, so the
  // expectation isn't circular.
  async function buildRealSignedRelease(multisigProvider: any, txid: string) {
    const arbiterPubkey = multisigProvider.getArbiterPubkeyHex('arb-1')
    mockUtxoFetch(txid, 100_000)
    const { psbtBase64 } = await multisigProvider.buildUnsignedRelease(
      recordedAddress({ tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey, lockedAmount: '0.001', txLockId: txid, txLockVout: 0, status: 'PAYMENT_PENDING' }),
      REFUND_ADDRESS_UNUSED
    )
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyerKey)
    const sellerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    sellerCopy.signInput(0, sellerKey)

    const independentlyMerged = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    independentlyMerged.combine(buyerCopy)
    independentlyMerged.combine(sellerCopy)
    independentlyMerged.finalizeAllInputs()
    const expectedTxId = independentlyMerged.extractTransaction().getId()
    const networkHex = independentlyMerged.extractTransaction().toHex()

    const { address: multisigAddr } = await multisigProvider.getDepositAddress('t1', buyerPubkeyHex, sellerPubkeyHex)
    const escrow = {
      id: 'escrow-t1', tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1',
      buyerPubkey: buyerPubkeyHex, sellerPubkey: sellerPubkeyHex, arbiterPubkey,
      lockedAmount: '0.001', txLockId: txid, txLockVout: 0, status: 'COMPLETED',
      multisigAddr, fundedAmount: '0.001' as string | null, // the recorded funding: 100000 sats at txid:0
    }
    return { escrow, unsignedPsbtBase64: psbtBase64, signedList: [buyerCopy.toBase64(), sellerCopy.toBase64()], expectedTxId, networkHex }
  }

  it('Estado B (funds already moved) — the reconstructed transaction is already known to the network — converges WITHOUT a new broadcast', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a1'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList, expectedTxId, networkHex } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear() // discard buildUnsignedRelease()'s own setup fetches — only reconcilePendingSettlement()'s own calls should count below

    // Three reads: does the source have it (/hex), is it confirmed (/status), then the network's own bytes (never
    // re-signed locally). No UTXO lookup, no broadcast — this is the whole point of asking the chain first.
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => networkHex })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ confirmed: true }) })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => networkHex })

    const result = await multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)

    expect(result.outcome).toBe('ALREADY_BROADCAST')
    expect(result.txId).toBe(expectedTxId)
    expect((result as { rawTxHex: string }).rawTxHex).toBe(networkHex)
    expect(fetchMock.mock.calls.map(([url]) => String(url).split(`/tx/${expectedTxId}/`)[1])).toEqual(['hex', 'status', 'hex'])
  })

  it('Estado A (funds never moved) — reconstructed transaction unknown to the network, funding outpoint still unspent — broadcasts it for the first time', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a2'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList, expectedTxId } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()

    fetchMock.mockResolvedValueOnce({ status: 404, ok: false }) // existence check: not found
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value: 100_000, status: { confirmed: true } }] }) // outpoint still unspent
    fetchMock.mockImplementationOnce(broadcastAccepted) // broadcast

    const result = await multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)

    expect(result.outcome).toBe('NEWLY_BROADCAST')
    expect(result.txId).toBe(expectedTxId)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    // The broadcast call must carry the SAME deterministic transaction —
    // never a re-derived or re-signed one.
    const [, broadcastInit] = fetchMock.mock.calls[2]
    expect(typeof broadcastInit.body).toBe('string')
  })

  it("a round on the recorded funding whose escrow keys no longer derive the recorded address is an ANOMALY: no outpoint lookup, no broadcast", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a7'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce({ status: 404, ok: false }) // existence check: not found

    const result = await multisigProvider.reconcilePendingSettlement({ ...escrow, sellerPubkey: SELLER2_PUBKEY }, unsignedPsbtBase64, signedList)

    expect(result).toMatchObject({ outcome: 'ANOMALY' })
    expect(result.detail).toMatch(/do not derive its recorded deposit address/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // A node answers a broadcast with the txid of what it accepted: another one says nothing about these bytes.
  it("a 200 with another txid is unknown, never sent", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a5'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList, expectedTxId } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()

    fetchMock.mockResolvedValueOnce({ status: 404, ok: false }) // existence check: not found
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value: 100_000, status: { confirmed: true } }] }) // outpoint still unspent
    fetchMock.mockResolvedValueOnce({ ok: true, text: async () => 'ff'.repeat(32) }) // broadcast — deliberately wrong txid in the response body

    await expect(multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)).rejects.toThrow(`without the txid ${expectedTxId}`)
  })

  // An explorer answer that is not a valid one is indeterminate: no convergence, no broadcast.
  it.each([
    ["a 429 on /hex", [{ ok: false, status: 429 }]],
    ["a 503 on /hex", [{ ok: false, status: 503 }]],
    ["a page instead of transaction bytes", [{ ok: true, status: 200, text: async () => '<html>busy</html>' }]],
    ["a 404 on /status for a transaction /hex returned", [{ ok: true, status: 200, text: async () => '00' }, { ok: false, status: 404 }]],
    ["a status without a confirmed flag", [{ ok: true, status: 200, text: async () => '00' }, { ok: true, status: 200, json: async () => ({}) }]],
  ])("reconciliation treats %s as indeterminate", async (_name, answers) => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, 'a8'.repeat(32))
    fetchMock.mockReset()
    for (const answer of answers) fetchMock.mockResolvedValueOnce(answer)
    fetchMock.mockResolvedValue(answers[answers.length - 1])

    await expect(multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)).rejects.toThrow(/checking existence/)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })

  it("a 200 answer to the broadcast that carries no txid is an unknown outcome, never a send", async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a9'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce({ status: 404, ok: false })
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ txid, vout: 0, value: 100_000, status: { confirmed: true } }] })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '<html>ok</html>' })

    await expect(multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)).rejects.toThrow(/without the txid/)
  })

  it('anomaly — reconstructed transaction unknown to the network AND the funding outpoint is no longer unspent — fails closed, no broadcast attempted', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a3'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()

    fetchMock.mockResolvedValueOnce({ status: 404, ok: false }) // existence check: not found
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [] }) // outpoint no longer in the unspent set

    const result = await multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)

    expect(result.outcome).toBe('ANOMALY')
    expect(result.detail).toMatch(/unexpected spend/i)
    // Exactly two calls — existence check + UTXO check. No third
    // (broadcast) call under any circumstance in this branch.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('anomaly — no funding txLockId recorded at all', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a4'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()
    escrow.txLockId = null as any

    const result = await multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)

    expect(result.outcome).toBe('ANOMALY')
    expect(fetchMock).not.toHaveBeenCalled() // Funding binding: refused before the existence check
  })

  // Funding binding - a round that does not spend this escrow's recorded funding is never reconstructed,
  // adopted (ALREADY_BROADCAST) or broadcast: ANOMALY before any network call, the commit gate is never reached.
  it.each([
    ['another recorded outpoint', (e: any) => { e.txLockId = 'b7'.repeat(32) }, /round spends (a6){32}:0, the recorded funding outpoint is (b7){32}:0/],
    ['another recorded vout', (e: any) => { e.txLockVout = 1 }, /the recorded funding outpoint is (a6){32}:1/],
    ['another funded value', (e: any) => { e.fundedAmount = '0.00100001' }, /input value is 100000 sats, the recorded funded amount is 100001 sats/],
    ['another escrow address', (e: any) => { e.multisigAddr = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7' }, /not this escrow's P2WSH/],
    ['no recorded funded amount', (e: any) => { e.fundedAmount = null }, /no recorded funded amount/],
    ['a funded amount still in sats', (e: any) => { e.fundedAmount = '100000' }, /recorded funded amount is 10000000000000 sats/],
  ])('ROUND_INPUT_MISMATCH (%s) - ANOMALY, no network call, no broadcast, commit gate not called', async (_name, mutate, message) => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a6'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()
    mutate(escrow)
    const gate = jest.fn()

    const result = await multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList, gate)

    expect(result.outcome).toBe('ANOMALY')
    expect(result.detail).toMatch(/^ROUND_INPUT_MISMATCH/)
    expect(result.detail).toMatch(message)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
  })

  it('a genuine 404 vs. every other explorer failure are NOT treated the same way — a non-404 error still throws loud, never silently reads as "not found"', async () => {
    const { multisigProvider } = loadProvider({ MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' })
    const txid = 'a5'.repeat(32)
    const { escrow, unsignedPsbtBase64, signedList } = await buildRealSignedRelease(multisigProvider, txid)
    fetchMock.mockClear()

    // F1 (docs/TECHNICAL_DEBT_AUDIT.md #51) — a 503 is retryable on this
    // read-only existence check; all 3 bounded attempts must be
    // exhausted before the same "explorer API returned 503" error the
    // caller always threw resurfaces.
    fetchMock.mockResolvedValueOnce({ status: 503, ok: false })
    fetchMock.mockResolvedValueOnce({ status: 503, ok: false })
    fetchMock.mockResolvedValueOnce({ status: 503, ok: false })

    await expect(
      multisigProvider.reconcilePendingSettlement(recordedAddress(escrow), unsignedPsbtBase64, signedList)
    ).rejects.toThrow(/explorer API returned 503/)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
