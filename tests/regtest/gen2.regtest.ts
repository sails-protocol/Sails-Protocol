// Gen-2 Taproot escrow on a real regtest chain, through the node's own services on PostgreSQL and Redis. Test keys only:
// five software accounts per escrow (fresh random seeds), never printed.
//   G2-C cooperative: all five roles prove possession (v2), both parties confirm the descriptor, the deposit is offered,
//        an outside wallet pays exactly the trade amount, the node binds that outpoint, the buyer authorizes its payout
//        address once, both parties sign the recorded plan (fee from the network's estimate, paid by the receiver; an estimate above
//        25 sat/vB proposes nothing), the node records and broadcasts it and
//        moves the escrow once the outpoint is seen spent; mined and confirmed.
//   G2-D dispute: same setup, the buyer opens a dispute, the arbiter is the holder of the pair's ruling key, its decision
//        v2 (REFUND) is bound to the funding outpoint; the seller authorizes its address; the losing party has no key in
//        the leaf; the seller with one operator does not complete it (outpoint unspent); a swapped destination is
//        refused; the seller plus two of the three operators complete it; mined and confirmed.
//   G2-E agreement during a dispute: the buyer opens a dispute, then both parties sign a cooperative refund before any
//        ruling; mined; the dispute closes without a ruling. Reputation is held for review: nobody's score changes and
//        the escrow and the trade still close.
//   G2-F reorg before the 3 confirmations: a cooperative release reaches 2 confirmations, its block leaves the active
//        chain; the escrow stays open and nothing is spent again, and a restarted node decides the same. Once the block
//        is back and the spend reaches 3 confirmations, a node process closes the escrow and stops right after
//        publishing; a new node process recovers the lost event handling once and the trade follows.
//   G2-G one escrow, dispute to payout: the buyer marks the payment sent and opens a dispute, the ruling key decides
//        RELEASE, the buyer and two operators sign; the last signature and every later node step run in separate
//        processes (interruption and resume on the same database), the closing one with no event handler; a new
//        process recovers the event once, and the trade completes.
//   G2-H the node closes on its own: after the last signature nobody calls the node again. Each reconciler tick runs in a
//        new node process (a restart). At 2 confirmations a tick does not close; the spend's block leaves the chain and
//        a tick decides nothing and sends nothing; the block is back and the 3rd confirmation arrives; a tick closes the
//        escrow once, as the node, and the trade follows; a later tick changes nothing.
//   A restart is a new node process (tests/regtest/gen2-node.ts) on the same database, Redis and chain.
//   In every case the escrow moves only once its spend has 3 confirmations, and the trade follows it. G2-C also takes
//   the closed payout out of the active chain (invalidateblock): the reorg check flags it for manual review, nothing is
//   spent again or moved twice, a restarted node does not record it again, and it records RECONFIRMED once the block is
//   back.
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import * as path from 'path'
import nacl from 'tweetnacl'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import { HDKey } from '@scure/bip32'
import { createExternalWallet } from './externalWallet'
import { cli, esplora, market, mine, SHIM_FEE_SATS_PER_VBYTE, startChain, startExplorer, waitFor } from './stack'

const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.regtest
const TPUB = { private: 0x04358394, public: 0x043587cf }
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
type Role = (typeof ROLES)[number]
const OPERATORS = ['gen2-regtest-op-1', 'gen2-regtest-op-2', 'gen2-regtest-op-3']
const SATS = 100_000
const freshAddress = () => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ECPair.makeRandom({ network }).publicKey), network }).address!

describe('BTC regtest: Gen-2 Taproot escrow', () => {
  jest.setTimeout(600_000)
  let explorer: Awaited<ReturnType<typeof startExplorer>>
  let wallet: ReturnType<typeof createExternalWallet>
  let prisma: any, escrowService: any, identityService: any, liquidityRouter: any, tradeService: any, gen2: any, spend: any, gate: any, terms: any, btc: any
  let zeroFeePolicyId: string
  let fixtures: any, identity: any

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    // Set before the product is loaded: its config is read at import time.
    Object.assign(process.env, {
      MULTISIG_EXPLORER_API_URL: explorer.url, MULTISIG_NETWORK: 'regtest', MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true',
      FUNDING_OPEN: 'true', TRUSTED_ARBITRATORS: OPERATORS.join(','), MULTISIG_SEED: randomBytes(32).toString('hex'),
    })
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    gen2 = require('../../src/modules/open-settlement/gen2-escrow.service')
    spend = require('../../src/modules/open-settlement/gen2-spend.service')
    gate = require('../../src/modules/open-settlement/gen2-gate')
    terms = require('../../src/modules/open-p2p/commitment-terms')
    btc = require('../../src/modules/open-settlement/gen2-btc')
    fixtures = require('../integration/helpers/committedPairFixture')
    identity = require('../integration/identityTestHelpers')
    const { intentEngine } = require('../../src/core/intent-engine')
    const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    require('../../src/common/events/handlers').registerEventHandlers()
    for (const id of OPERATORS) {
      await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey: Buffer.from(nacl.sign.keyPair().publicKey).toString('hex'), displayName: 'Gen-2 Regtest Operator' } })
    }
    const live = await prisma.feePolicyVersion.findFirst({ where: { railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED' } })
    zeroFeePolicyId = live?.id ?? (await prisma.feePolicyVersion.create({
      data: { label: 'gen2-zero', railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, createdBy: 'regtest' },
    })).id
    wallet = createExternalWallet()
    await wallet.fund('0.01')
  })
  afterAll(async () => {
    await explorer?.close()
    if (prisma) await prisma.$disconnect()
    await identity?.closeTestRedis?.()
  })

  /** Signs a virtual proof (possession or destination) with the role's …/0/0 key through the leaf the SDK names. */
  function signProof(toSign: bitcoin.Transaction, escrow: any, accounts: Record<Role, HDKey>, role: Role): string {
    const leaf = Buffer.from(role.startsWith('ARBITER') ? escrow.leaves.buyerQuorum : escrow.leaves.buyerSeller, 'hex')
    const sighash = toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, btc.gen2TapleafHash(leaf))
    return Buffer.from(ecc.signSchnorr(sighash, accounts[role].deriveChild(0).deriveChild(0).privateKey!)).toString('hex')
  }

  const BRANCH: Record<string, Record<string, number>> = {
    BILATERAL: { BUYER: 0, SELLER: 0 },
    BUYER_WITH_QUORUM: { BUYER: 2, ARBITER_1: 0, ARBITER_2: 0, ARBITER_3: 0 },
    SELLER_WITH_QUORUM: { SELLER: 2, ARBITER_1: 2, ARBITER_2: 2, ARBITER_3: 2 },
  }
  /** A signer's answer to the node's PSBT: the role's key for the offered leaf. */
  function signSpend(psbtB64: string, path: string, accounts: Record<Role, HDKey>, role: Role): string {
    const psbt = bitcoin.Psbt.fromBase64(psbtB64, { network })
    const input = psbt.data.inputs[0]
    const leafHash = input.tapBip32Derivation![0].leafHashes[0]
    const sighash = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()).hashForWitnessV1(0, [input.witnessUtxo!.script], [input.witnessUtxo!.value], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    const key = accounts[role].deriveChild(BRANCH[path][role]).deriveChild(0)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: Buffer.from(key.publicKey!.subarray(1)), leafHash, signature: Buffer.from(ecc.signSchnorr(sighash, key.privateKey!)) }] })
    return psbt.toBase64()
  }

  /** An escrow funded on chain and bound by the node, with every proof the deposit needs. */
  async function fundedEscrow() {
    const seller = await identity.registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await identity.registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'OTHER' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await fixtures.acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    await fixtures.commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) } })
    const created = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: '0.001', asset: 'BTC' }, seller.id)
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: created.id } })
    const ids: Record<Role, string> = { BUYER: buyer.id, SELLER: seller.id, ARBITER_1: OPERATORS[0], ARBITER_2: OPERATORS[1], ARBITER_3: OPERATORS[2] }
    const accounts = Object.fromEntries(ROLES.map((r) => [r, HDKey.fromMasterSeed(randomBytes(32), TPUB).derive("m/86'/1'/0'")])) as Record<Role, HDKey>
    for (const role of ROLES) await gen2.registerGen2AccountKey(created.id, role, ids[role], accounts[role].publicExtendedKey)
    const { escrow, checksum } = await gen2.loadPolicyEscrow(created.id)
    for (const role of ROLES) {
      const c = await gen2.issueGen2PossessionChallenge(created.id, role, ids[role])
      const toSign = btc.gen2PossessionRequest({ network: 'regtest', escrowId: created.id, role, challenge: c.challenge }, escrow).toSign
      await gen2.submitGen2Possession(created.id, role, ids[role], c.challenge, signProof(toSign, escrow, accounts, role))
    }
    for (const role of ['BUYER', 'SELLER'] as const) await gen2.confirmGen2Descriptor(created.id, role, ids[role], checksum)
    const offerAddr = await gen2.gen2DepositOffer(created.id, ids.SELLER, escrow.address)
    expect(offerAddr.address).toBe(escrow.address)

    const txid = await wallet.pay(escrow.address, SATS)
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${escrow.address}/utxo`)) as { txid: string }[]).some((u) => u.txid === txid) ? true : undefined)
    await mine(2)
    const locked = await escrowService.lockFunds(created.id, ids.SELLER)
    expect(locked).toMatchObject({ status: 'FUNDS_LOCKED', txLockId: txid })
    return { escrowId: created.id, tradeId: trade.id, ids, accounts, escrow, funded: { txid, vout: locked.txLockVout as number } }
  }

  async function authorize(e: Awaited<ReturnType<typeof fundedEscrow>>, role: 'BUYER' | 'SELLER', address: string) {
    const r = await gen2.gen2DestinationRequestFor(e.escrowId, role, e.ids[role], address)
    const toSign = btc.gen2DestinationRequest({ network: 'regtest', escrowId: e.escrowId, role, funded: e.funded, address }, e.escrow).toSign
    expect(r.message).toBe(btc.gen2DestinationMessage({ network: 'regtest', escrowId: e.escrowId, role, funded: e.funded, address }, e.escrow))
    await gen2.submitGen2Destination(e.escrowId, role, e.ids[role], address, signProof(toSign, e.escrow, e.accounts, role))
  }

  /** The last signature sends the spend; the escrow and its trade move only at 3 confirmations, never before. */
  async function minedPayout(e: { escrowId: string; tradeId: string }, last: Promise<{ txid: string; complete: boolean }>, by: string, terminal: 'COMPLETED' | 'REFUNDED', request: { feeSats: string; funded: { amountSats: string }; destination: { address: string; amountSats: string } }) {
    const sent = await last
    expect(sent).toMatchObject({ complete: false, sent: true, seen: true })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).not.toBe(terminal)
    for (const n of [1, 2]) {
      await mine(1)
      expect(await spend.submitGen2SpendSignature(e.escrowId, by, 'mined')).toMatchObject({ complete: false, seen: true, confirmations: n })
      expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).not.toBe(terminal) // waiting for confirmation
    }
    await mine(1)
    expect(await spend.submitGen2SpendSignature(e.escrowId, by, 'mined')).toMatchObject({ complete: true, status: terminal, txid: sent.txid })
    const tradeStatus = terminal === 'COMPLETED' ? 'COMPLETED' : 'CANCELLED'
    await waitFor(`the trade ${tradeStatus}`, async () => ((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status === tradeStatus ? true : undefined))
    await confirmedPayout(sent.txid, request)
    return sent
  }
  /** Mined, one output to the destination; the receiver paid the fee proposed from the estimate, within the pilot limits. */
  async function confirmedPayout(txid: string, request: { feeSats: string; funded: { amountSats: string }; destination: { address: string; amountSats: string } }) {
    const tx = JSON.parse(await esplora(`/tx/${txid}`)) as { status: { confirmed: boolean }; fee: number; weight: number; vout: { scriptpubkey_address: string; value: number }[] }
    expect(tx.status.confirmed).toBe(true)
    expect(tx.vout).toHaveLength(1)
    expect(tx.vout[0]).toMatchObject({ scriptpubkey_address: request.destination.address, value: Number(request.destination.amountSats) })
    expect(tx.fee).toBe(Number(request.feeSats))
    expect(Number(request.funded.amountSats) - tx.fee).toBe(Number(request.destination.amountSats)) // net = gross - fee
    const rate = tx.fee / (tx.weight / 4)
    expect(rate).toBeGreaterThanOrEqual(SHIM_FEE_SATS_PER_VBYTE) // the estimate, over a size bound a little above the real size
    expect(rate).toBeLessThan(SHIM_FEE_SATS_PER_VBYTE * 1.2)
    expect(tx.fee * 20).toBeLessThanOrEqual(Number(request.funded.amountSats)) // within 5%
    console.log(`[gen2] fee ${tx.fee} sats at ${rate.toFixed(2)} sat/vB (estimate ${SHIM_FEE_SATS_PER_VBYTE}), net ${tx.vout[0].value} of ${request.funded.amountSats}`)
  }
  /** A restart: a new Sails node process (gen2-node.ts) on the same database, Redis and chain, nothing kept in memory.
   *  It runs one operation and stops; returns its result. Not blocking: the test's explorer shim answers it meanwhile. */
  async function inNewProcess(op: 'sign' | 'reconcile' | 'refund' | 'sweep' | 'recover' | 'close-and-stop' | 'tick', escrowId: string, participantId = '', ...rest: string[]): Promise<any> {
    const run = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ['-r', 'ts-node/register', path.join(__dirname, 'gen2-node.ts'), op, escrowId, participantId, ...rest], {
        cwd: path.resolve(__dirname, '../..'), env: { ...process.env, TS_NODE_TRANSPILE_ONLY: '1' }, encoding: 'utf8', timeout: 180_000, maxBuffer: 64 * 1024 * 1024,
      }, (err, stdout, stderr) => resolve({ status: err ? Number((err as NodeJS.ErrnoException).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }))
    })
    const lines = run.stdout.split('\n')
    const at = lines.findIndex((l) => l.startsWith('GEN2_NODE_RESULT '))
    if (at < 0) throw new Error(`gen2 node ${op} gave no result (exit ${run.status}): ${run.stderr.slice(-2000)}`)
    const json = lines[at].slice('GEN2_NODE_RESULT '.length)
    // The child exits only after its write is flushed: the end line follows with the result's exact length.
    expect(lines[at + 1]).toBe(`GEN2_NODE_END ${json.length}`)
    const res = JSON.parse(json)
    expect(res.pid).not.toBe(process.pid)
    console.log(`[gen2] node process ${res.pid} (test process ${process.pid}) ${op} ${escrowId}: exit ${run.status}`)
    if (!res.ok) throw new Error(`gen2 node ${op}: ${res.error}`)
    return res.result
  }
  const unspent = async (e: { funded: { txid: string; vout: number } }) =>
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: false })

  it('G2-C: cooperative release, both parties sign, mined', async () => {
    const e = await fundedEscrow()
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    await expect(authorize(e, 'BUYER', freshAddress())).rejects.toThrow(/cannot be changed/)
    // A fee peak above the pilot limit proposes nothing; once the estimate is back within it, the plan is proposed.
    market.feeRate = 30
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'RELEASE')).rejects.toThrow(/above the cap of 25 sat\/vB/)
    market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'RELEASE')
    expect(r).toMatchObject({ path: 'BILATERAL', destination: { role: 'BUYER', address: payout }, maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500 })
    expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'RELEASE')).toMatchObject({ complete: false })
    await unspent(e)
    const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'RELEASE'), e.ids.BUYER, 'COMPLETED', r)
    console.log(`[gen2] cooperative ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)

    // After closing: the payout leaves the active chain. The reorg check flags it; no new spend, no second move.
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const sweepFor = async () => {
      const r = await sweepMultisigReleaseReorgs()
      return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, (v as any[]).filter((x) => (typeof x === 'string' ? x : x.escrowId) === e.escrowId)]))
    }
    expect((await sweepFor()).observedBaseline).toEqual([e.escrowId])
    const block = JSON.parse(await esplora(`/tx/${done.txid}/status`)).block_hash as string
    cli('invalidateblock', block)
    await waitFor('the payout back in the mempool', async () => (JSON.parse(await esplora(`/tx/${done.txid}/status`)).confirmed === false ? true : undefined))
    expect((await sweepFor()).requiresManualReview).toEqual([expect.objectContaining({ reason: expect.stringMatching(/back in the mempool/) })])
    expect((await sweepFor()).stillPending).toEqual([e.escrowId]) // recorded once
    const events = await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })
    // After a restart (new processes, same database): the same decisions from the database alone, nothing recorded or
    // sent again, no other spend.
    const swept = await inNewProcess('sweep', e.escrowId)
    expect(swept.stillPending).toContain(e.escrowId)
    expect(swept.requiresManualReview.map((x: { escrowId: string }) => x.escrowId)).not.toContain(e.escrowId)
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ txid: done.txid })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'EscrowError' }) // refused by the escrow rules, not by an outage
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('COMPLETED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })).toBe(events)
    expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, 'again')).toMatchObject({ txid: done.txid })
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')).rejects.toThrow()
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('COMPLETED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })).toBe(events)
    cli('reconsiderblock', block)
    await waitFor('the payout confirmed again', async () => (JSON.parse(await esplora(`/tx/${done.txid}/status`)).confirmed === true ? true : undefined))
    expect((await sweepFor()).reconfirmed).toEqual([e.escrowId])
    const kinds = (await prisma.escrowReleaseEvidence.findMany({ where: { escrowId: e.escrowId }, orderBy: { recordedAt: 'asc' } })).map((x: { kind: string }) => x.kind)
    expect(kinds).toEqual(['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED', 'RECONFIRMED'])
    console.log(`[gen2] reorg of ${done.txid}: ${kinds.join(' -> ')}`)
    console.log('REGTEST GEN2 COOPERATIVE: PASS')
  })

  it('G2-D: dispute, the ruling key decides, the seller plus two operators execute, mined; refusals hold', async () => {
    const e = await fundedEscrow()
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const pair = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId }, include: { commitmentPair: true } })
    const arbiterRef = (pair.commitmentPair.arbitration as { arbiterRef: string }).arbiterRef
    const rulingKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key (test only)
    expect(Buffer.from(rulingKey.publicKey).toString('hex')).toBe(arbiterRef)
    const ruler = (await prisma.user.findUnique({ where: { publicKey: arbiterRef } })) ?? (await prisma.user.create({ data: { id: `gen2-regtest-ruler-${randomBytes(4).toString('hex')}`, publicKey: arbiterRef, displayName: 'Gen-2 Regtest Authority' } }))

    const dispute = await getDisputeService().raiseDispute(e.tradeId, e.ids.BUYER, 'gen-2 regtest dispute')
    expect(dispute.arbiterId).toBe(ruler.id)
    const issuedAt = new Date().toISOString()
    const decide = (outpoint: string) => signAuthorityDecision({ disputeId: dispute.id, escrowId: e.escrowId, appealRound: 0, authorityId: ruler.id, outcome: 'REFUND', buyerBps: null, issuedAt, version: 2, outpoint }, rulingKey.secretKey)
    await expect(getDisputeService().resolveDispute(dispute.id, ruler.id, 'REFUND', undefined, undefined, undefined, decide(`${e.funded.txid}:${e.funded.vout + 1}`), issuedAt, 2)).rejects.toMatchObject({ statusCode: 403 })
    await getDisputeService().resolveDispute(dispute.id, ruler.id, 'REFUND', undefined, undefined, undefined, decide(`${e.funded.txid}:${e.funded.vout}`), issuedAt, 2)

    const payout = freshAddress()
    await authorize(e, 'SELLER', payout)
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.BUYER)).rejects.toThrow(/Not a signer/) // the losing party
    const r = await spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0])
    expect(r).toMatchObject({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM', destination: { role: 'SELLER', address: payout }, decision: { arbiterRef } })

    const swapped = bitcoin.Psbt.fromBase64(r.psbt, { network })
    ;(swapped as any).__CACHE.__TX.outs[0].script = bitcoin.address.toOutputScript(freshAddress(), network)
    await expect(spend.submitGen2SpendSignature(e.escrowId, OPERATORS[0], signSpend(swapped.toBase64(), r.path, e.accounts, 'ARBITER_1'))).rejects.toThrow(/not the transaction of this decision/)

    await spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'))
    expect(await spend.submitGen2SpendSignature(e.escrowId, OPERATORS[0], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_1'))).toMatchObject({ complete: false })
    await unspent(e)
    const last = spend.submitGen2SpendSignature(e.escrowId, OPERATORS[2], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_3'))
    const done = await minedPayout(e, last.then((x: any) => { expect(x.signers).toEqual(expect.arrayContaining(['SELLER', 'ARBITER_1', 'ARBITER_3'])); return x }), e.ids.SELLER, 'REFUNDED', r)
    expect(await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).toMatchObject({ status: 'RESOLVED', ruling: 'REFUND', resolution: 'RULING' })
    console.log(`[gen2] dispute ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    console.log('REGTEST GEN2 DISPUTE: PASS')
  })

  it('G2-E: both parties agree on a refund during a dispute, before any ruling, mined; the dispute closes without a ruling', async () => {
    const e = await fundedEscrow()
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const dispute = await getDisputeService().raiseDispute(e.tradeId, e.ids.BUYER, 'gen-2 regtest agreement during a dispute')
    const payout = freshAddress()
    await authorize(e, 'SELLER', payout)
    await expect(spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0])).rejects.toThrow(/only a cooperative spend of both parties/)
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.BUYER, 'REFUND', true)
    expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
    const scores = async () => (await prisma.user.findMany({ where: { id: { in: [e.ids.BUYER, e.ids.SELLER] } }, orderBy: { id: 'asc' }, select: { id: true, reputationScore: true } }))
    const scoresBefore = await scores()
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND', true)
    const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'REFUND', true), e.ids.SELLER, 'REFUNDED', r)
    expect(await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).toMatchObject({ status: 'RESOLVED', ruling: null, resolution: 'AGREEMENT' })
    // Reputation waits for a human decision: held, nobody's score moves automatically, and the escrow and trade close.
    const closing = await prisma.escrowEvent.findFirstOrThrow({ where: { escrowId: e.escrowId, toStatus: 'REFUNDED' } })
    await waitFor('the settlement held for review', async () => ((await prisma.eventProjectionClaim.count({ where: { eventId: closing.id, projectionKey: 'settlement.provenance-held' } })) === 1 ? true : undefined))
    expect(await prisma.eventProjectionClaim.count({ where: { eventId: closing.id, projectionKey: 'reputation.outcome' } })).toBe(0)
    expect(await scores()).toEqual(scoresBefore)
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status).toBe('CANCELLED')
    console.log(`[gen2] agreement ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    console.log('REGTEST GEN2 AGREEMENT DURING DISPUTE: PASS')
  })

  it('G2-F: the spend loses its block before 3 confirmations; the escrow stays open, nothing is spent again, a restarted node decides the same; it closes once at 3', async () => {
    // From the spend on, every node step runs in its own process that starts from nothing and exits; this test process
    // only drives the chain and reads the database.
    const e = await fundedEscrow()
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'RELEASE')
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'RELEASE')
    const sent = await inNewProcess('sign', e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'RELEASE')
    expect(sent).toMatchObject({ complete: false, sent: true })
    await mine(2)
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: false, confirmations: 2 })
    const status = async () => (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status
    const counts = async () => ({
      status: await status(),
      events: await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } }),
      broadcasts: await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } }),
    })
    const before = await counts()
    expect(before).toMatchObject({ status: 'PAYMENT_PENDING', broadcasts: 1 })

    // Before 3 confirmations: the block leaves the active chain; a new process decides from the database alone.
    const block = JSON.parse(await esplora(`/tx/${sent.txid}/status`)).block_hash as string
    cli('invalidateblock', block)
    await waitFor('the spend back in the mempool', async () => (JSON.parse(await esplora(`/tx/${sent.txid}/status`)).confirmed === false ? true : undefined))
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.SELLER)).toMatchObject({ complete: false, txid: sent.txid, confirmations: 0 })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'EscrowError' }) // refused by the escrow rules, not by an outage
    expect(await counts()).toEqual(before)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid }) // no other spend

    cli('reconsiderblock', block)
    await waitFor('the spend confirmed again', async () => (JSON.parse(await esplora(`/tx/${sent.txid}/status`)).confirmed === true ? true : undefined))
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: false, confirmations: 2 })
    await mine(1)
    // At 3: a process with no event handler attached closes the escrow and exits: the transition is published, never handled.
    expect(await inNewProcess('close-and-stop', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: true, status: 'COMPLETED', txid: sent.txid })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 }) // moved exactly once
    // A new process runs the reconciler: its projection recovery applies the lost handlers once, nothing sent again.
    const recovered = await inNewProcess('recover', e.escrowId)
    expect(recovered).toMatchObject({ wasProjected: false, projected: true, failed: [] }) // lost, then recovered
    const { tradeId } = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: tradeId } })).status).toBe('COMPLETED')
    const closing = await prisma.escrowEvent.findFirstOrThrow({ where: { escrowId: e.escrowId, toStatus: 'COMPLETED' } })
    expect(await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: closing.id } })).toBe(1)
    // After 3 confirmations: one more new process returns the same txid and refuses the refund; nothing repeated.
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.SELLER)).toMatchObject({ txid: sent.txid })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'EscrowError' })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 })
    expect(await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: closing.id } })).toBe(1)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).txReleaseId).toBe(sent.txid)
    await confirmedPayout(sent.txid, r)
    console.log(`[gen2] reorg before 3 confirmations: ${sent.txid} stayed open at 0, closed once at 3, its lost projection recovered by a new process`)
    console.log('REGTEST GEN2 REORG BEFORE CLOSE: PASS')
  })

  it("G2-H: nobody comes back after the last signature; the node's reconciler closes the escrow once at 3 confirmations, across restarts and a reorg, sending nothing", async () => {
    const e = await fundedEscrow()
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
    await authorize(e, 'BUYER', freshAddress())
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'RELEASE')
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'RELEASE')
    const sent = await inNewProcess('sign', e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'RELEASE')
    expect(sent).toMatchObject({ complete: false, sent: true })
    // From here on no participant calls the node: only the chain moves and reconciler ticks run, each in a new process.
    const counts = async () => ({
      status: (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status,
      events: await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } }),
      broadcasts: await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } }),
    })
    const outspend = async () => JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))
    const waiting = { closed: [], manualReview: [], failed: [] }

    await mine(2)
    const before = await counts()
    expect(before).toMatchObject({ status: 'PAYMENT_PENDING', broadcasts: 1 })
    expect(await inNewProcess('tick', e.escrowId)).toMatchObject(waiting) // 2 confirmations: not closed
    expect(await counts()).toEqual(before)

    // The spend's block leaves the active chain before the 3rd confirmation: no final state, nothing sent again.
    const block = JSON.parse(await esplora(`/tx/${sent.txid}/status`)).block_hash as string
    cli('invalidateblock', block)
    await waitFor('the spend back in the mempool', async () => (JSON.parse(await esplora(`/tx/${sent.txid}/status`)).confirmed === false ? true : undefined))
    expect(await inNewProcess('tick', e.escrowId)).toMatchObject(waiting)
    expect(await counts()).toEqual(before)
    expect(await outspend()).toMatchObject({ spent: true, txid: sent.txid }) // still the recorded spend, no other

    cli('reconsiderblock', block)
    await waitFor('the spend confirmed again', async () => (JSON.parse(await esplora(`/tx/${sent.txid}/status`)).confirmed === true ? true : undefined))
    expect(await inNewProcess('tick', e.escrowId)).toMatchObject(waiting) // back at 2: still not closed
    expect(await counts()).toEqual(before)

    await mine(1)
    const closing = await inNewProcess('tick', e.escrowId)
    expect(closing).toMatchObject({ closed: [{ escrowId: e.escrowId, txid: sent.txid, status: 'COMPLETED' }], manualReview: [], failed: [], projected: true })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 }) // moved exactly once
    const event = await prisma.escrowEvent.findFirstOrThrow({ where: { escrowId: e.escrowId, toStatus: 'COMPLETED' } })
    expect(event.triggeredBy).toBe(spend.GEN2_CLOSE_ACTOR)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).txReleaseId).toBe(sent.txid)
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status).toBe('COMPLETED')
    expect(await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: event.id } })).toBe(1)

    // A later tick, again in a new process: nothing closed, recorded, published or sent again.
    expect(await inNewProcess('tick', e.escrowId)).toMatchObject({ closed: [], manualReview: [], failed: [] })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 })
    expect(await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: event.id } })).toBe(1)
    expect(await outspend()).toMatchObject({ spent: true, txid: sent.txid })
    await confirmedPayout(sent.txid, r)
    console.log(`[gen2] closed by the node: ${sent.txid} not closed at 2, unchanged through a reorg, closed once at 3 by ${event.triggeredBy}`)
    console.log('REGTEST GEN2 NODE CLOSE: PASS')
  })

  it('G2-G: one escrow from dispute to payout: ruling RELEASE, signed across interrupted processes, closed once, its lost event recovered', async () => {
    const e = await fundedEscrow()
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const pair = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId }, include: { commitmentPair: true } })
    const arbiterRef = (pair.commitmentPair.arbitration as { arbiterRef: string }).arbiterRef
    const rulingKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key (test only)
    const ruler = (await prisma.user.findUnique({ where: { publicKey: arbiterRef } })) ?? (await prisma.user.create({ data: { id: `gen2-regtest-ruler-${randomBytes(4).toString('hex')}`, publicKey: arbiterRef, displayName: 'Gen-2 Regtest Authority' } }))
    const dispute = await getDisputeService().raiseDispute(e.tradeId, e.ids.BUYER, 'gen-2 regtest: paid, not released')
    const issuedAt = new Date().toISOString()
    const decision = signAuthorityDecision({ disputeId: dispute.id, escrowId: e.escrowId, appealRound: 0, authorityId: ruler.id, outcome: 'RELEASE', buyerBps: null, issuedAt, version: 2, outpoint: `${e.funded.txid}:${e.funded.vout}` }, rulingKey.secretKey)
    await getDisputeService().resolveDispute(dispute.id, ruler.id, 'RELEASE', undefined, undefined, undefined, decision, issuedAt, 2)

    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    // The seller authorizes its own address too, so a refund attempt reaches the outpoint's one-spend rule.
    await authorize(e, 'SELLER', freshAddress())
    const r = await spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0])
    expect(r).toMatchObject({ kind: 'RELEASE', destination: { role: 'BUYER', address: payout }, decision: { arbiterRef } })
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'))
    expect(await spend.submitGen2SpendSignature(e.escrowId, OPERATORS[0], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_1'))).toMatchObject({ complete: false })
    await unspent(e)
    const counts = async () => ({
      status: (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status,
      events: await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } }),
      broadcasts: await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } }),
    })
    const before = await counts()
    expect(before).toMatchObject({ status: 'DISPUTED', broadcasts: 0 })
    const refundRefused = { refused: true, by: 'EscrowError', error: expect.stringMatching(/no other spend is accepted/) }

    // From the last signature on, every node step runs in its own process that starts from nothing and exits.
    const sent = await inNewProcess('sign', e.escrowId, OPERATORS[2], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_3'))
    expect(sent).toMatchObject({ complete: false, sent: true })
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: false, txid: sent.txid, confirmations: 0 })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject(refundRefused)
    expect(await counts()).toEqual({ ...before, broadcasts: 1 })
    await mine(2)
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: false, txid: sent.txid, confirmations: 2 })
    expect(await counts()).toEqual({ ...before, broadcasts: 1 }) // still waiting for confirmation
    await mine(1)
    expect(await inNewProcess('close-and-stop', e.escrowId, e.ids.BUYER)).toMatchObject({ complete: true, status: 'COMPLETED', txid: sent.txid })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 })
    const recovered = await inNewProcess('recover', e.escrowId)
    expect(recovered).toMatchObject({ wasProjected: false, projected: true, failed: [] }) // lost, then recovered
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status).toBe('COMPLETED')
    const closing = await prisma.escrowEvent.findFirstOrThrow({ where: { escrowId: e.escrowId, toStatus: 'COMPLETED' } })
    expect(await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: closing.id } })).toBe(1)
    expect(await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).toMatchObject({ status: 'RESOLVED', ruling: 'RELEASE', resolution: 'RULING' })

    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ txid: sent.txid }) // a signer of this path; the seller is not one
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'EscrowError' })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 })
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid })
    await confirmedPayout(sent.txid, r)
    console.log(`[gen2] one escrow, dispute to payout: ruling RELEASE -> ${sent.txid}, closed once at 3, its lost projection recovered by a new process`)
    console.log('REGTEST GEN2 SAME ESCROW DISPUTE TO PAYOUT: PASS')
  })
})
