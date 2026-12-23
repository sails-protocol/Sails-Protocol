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
import { cli, esplora, market, mine, SHIM_FEE_SATS_PER_VBYTE, startChain, startExplorer, synced, waitFor } from './stack'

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
  let httpApp: any

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    // Set before the product is loaded: its config is read at import time.
    Object.assign(process.env, {
      MULTISIG_EXPLORER_API_URL: explorer.url, MULTISIG_NETWORK: 'regtest', MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true',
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
  // A scenario that takes a block out of the active chain puts it back even when it fails midway.
  const outOfChain = new Set<string>()
  const invalidate = (block: string) => { outOfChain.add(block); cli('invalidateblock', block) }
  const reconsider = (block: string) => { cli('reconsiderblock', block); outOfChain.delete(block) }
  afterEach(() => { for (const block of [...outOfChain]) reconsider(block) })

  afterAll(async () => {
    await httpApp?.close()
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
  async function fundedEscrow(sats = SATS, paymentWindowMinutes?: number, beforeDeposit?: (tradeId: string, sellerId: string) => Promise<void>) {
    const btcAmount = (sats / 1e8).toFixed(8)
    const seller = await identity.registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await identity.registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: btcAmount, maxAmount: btcAmount, paymentMethod: 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: btcAmount, acceptedEnvelopeId: await fixtures.acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    await fixtures.commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', amount: btcAmount, minAmount: btcAmount, feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) }, ...(paymentWindowMinutes ? { paymentWindowMinutes } : {}) })
    const created = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: btcAmount, asset: 'BTC' }, seller.id)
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
    if (beforeDeposit) await beforeDeposit(trade.id, seller.id)

    // One funding of the wallet does not cover every scenario's deposits: top it up when it runs short.
    if (!(await wallet.canPay(sats))) await wallet.fund('0.01')
    const txid = await wallet.pay(escrow.address, sats)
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
  // The node reads the deposit output's spend, not only the spend's status: wait until the explorer shows both (after a
  // broadcast or a block leaving or rejoining the chain it can answer one before the other), and its tip on a rejoin.
  type Funded = { funded: { txid: string; vout: number } }
  const seenAs = (what: string, e: Funded, txid: string, confirmed: boolean) => waitFor(what, async () =>
    (JSON.parse(await esplora(`/tx/${txid}/status`)).confirmed === confirmed
      && JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`)).txid === txid ? true : undefined))
  const backInMempool = (what: string, e: Funded, txid: string) => seenAs(what, e, txid, false)
  const backInChain = async (what: string, e: Funded, txid: string) => { await seenAs(what, e, txid, true); await synced() }
  const unspent = async (e: { funded: { txid: string; vout: number } }) =>
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: false })

  // G2-J needs the payment window CLOSED: the seller asks for the refund once the buyer's time to pay ran out (while it is open
  // the seller's refund signature is refused, G2-W). The window is real time on the database clock, at least 15 minutes, and
  // nothing in the product moves it, so G2-J's three escrows are funded and authorized here, first, and their window runs out
  // while the other scenarios run; G2-J, last in the file, waits only for what is left.
  const lateRefund: { e: Awaited<ReturnType<typeof fundedEscrow>>; payout: string }[] = []
  it('G2-J setup: three escrows with the minimum payment window (15 min), both payout addresses authorized, the window open', async () => {
    const { gen2PaymentWindow } = require('../../src/modules/open-settlement/gen2-window')
    for (let i = 0; i < 3; i++) {
      const e = await fundedEscrow(SATS, 15)
      const payout = freshAddress()
      await authorize(e, 'SELLER', payout)
      await authorize(e, 'BUYER', freshAddress()) // both, so the mark itself is allowed; the window starts at the later one
      expect(await gen2PaymentWindow(e.escrowId)).toMatchObject({ minutes: 15, open: true })
      lateRefund.push({ e, payout })
    }
  })

  it('G2-C: cooperative release, both parties sign, mined', async () => {
    const e = await fundedEscrow()
    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    await authorize(e, 'SELLER', freshAddress())
    // The payment is marked only after both parties authorized their payout address for the funded deposit.
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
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
    invalidate(block)
    await backInMempool('the payout back in the mempool', e, done.txid)
    expect((await sweepFor()).requiresManualReview).toEqual([expect.objectContaining({ reason: expect.stringMatching(/back in the mempool/) })])
    expect((await sweepFor()).stillPending).toEqual([e.escrowId]) // recorded once
    const events = await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })
    // After a restart (new processes, same database): the same decisions from the database alone, nothing recorded or
    // sent again, no other spend.
    const swept = await inNewProcess('sweep', e.escrowId)
    expect(swept.stillPending).toContain(e.escrowId)
    expect(swept.requiresManualReview.map((x: { escrowId: string }) => x.escrowId)).not.toContain(e.escrowId)
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.BUYER)).toMatchObject({ txid: done.txid })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'AppError', code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' }) // refused by the escrow rules (409, the escrow is closed), not by an outage
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('COMPLETED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })).toBe(events)
    expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, 'again')).toMatchObject({ txid: done.txid })
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')).rejects.toThrow()
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('COMPLETED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } })).toBe(events)
    reconsider(block)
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

  it('G2-E: during a dispute no cooperative spend is accepted: a refund the buyer signed before it never completes, nothing is spent before the ruling, the ruling executes, mined', async () => {
    const e = await fundedEscrow()
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const pair = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId }, include: { commitmentPair: true } })
    const arbiterRef = (pair.commitmentPair.arbitration as { arbiterRef: string }).arbiterRef
    const rulingKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key (test only)
    const ruler = (await prisma.user.findUnique({ where: { publicKey: arbiterRef } })) ?? (await prisma.user.create({ data: { id: `gen2-regtest-ruler-${randomBytes(4).toString('hex')}`, publicKey: arbiterRef, displayName: 'Gen-2 Regtest Authority' } }))
    const payout = freshAddress()
    await authorize(e, 'SELLER', payout)
    // Before the dispute, the buyer signs the deposit's cooperative refund.
    const coop = await spend.gen2SpendRequestFor(e.escrowId, e.ids.BUYER, 'REFUND', true)
    expect(coop).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(coop.psbt, coop.path, e.accounts, 'BUYER'), 'REFUND', true)
    const dispute = await getDisputeService().raiseDispute(e.tradeId, e.ids.BUYER, 'gen-2 regtest: no agreement during a dispute')
    const disputed = { statusCode: 409, code: 'GEN2_COOPERATIVE_SPEND_DISPUTED' }
    const sellerCoop = () => spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(coop.psbt, coop.path, e.accounts, 'SELLER'), 'REFUND', true)
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND', true)).rejects.toMatchObject(disputed)
    await expect(sellerCoop()).rejects.toMatchObject(disputed)
    await expect(spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0])).rejects.toThrow(/nothing can be spent before the ruling/)
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(0)
    await unspent(e)

    const issuedAt = new Date().toISOString()
    const decision = signAuthorityDecision({ disputeId: dispute.id, escrowId: e.escrowId, appealRound: 0, authorityId: ruler.id, outcome: 'REFUND', buyerBps: null, issuedAt, version: 2, outpoint: `${e.funded.txid}:${e.funded.vout}` }, rulingKey.secretKey)
    await getDisputeService().resolveDispute(dispute.id, ruler.id, 'REFUND', undefined, undefined, undefined, decision, issuedAt, 2)
    await expect(sellerCoop()).rejects.toMatchObject(disputed) // the old agreement stays refused after the ruling too
    const r = await spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0])
    expect(r).toMatchObject({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM', destination: { role: 'SELLER', address: payout }, decision: { arbiterRef } })
    await spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'))
    expect(await spend.submitGen2SpendSignature(e.escrowId, OPERATORS[0], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_1'))).toMatchObject({ complete: false })
    await unspent(e)
    const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, OPERATORS[2], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_3')), e.ids.SELLER, 'REFUNDED', r)
    expect(await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).toMatchObject({ status: 'RESOLVED', ruling: 'REFUND', resolution: 'RULING' })
    expect(await prisma.gen2SpendSignature.findMany({ where: { escrowId: e.escrowId, path: 'BILATERAL' }, select: { role: true } })).toEqual([{ role: 'BUYER' }]) // only the signature from before the dispute
    console.log(`[gen2] ruling after a refused agreement ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    console.log('REGTEST GEN2 NO AGREEMENT DURING DISPUTE: PASS')
  })

  it('G2-F: the spend loses its block before 3 confirmations; the escrow stays open, nothing is spent again, a restarted node decides the same; it closes once at 3', async () => {
    // From the spend on, every node step runs in its own process that starts from nothing and exits; this test process
    // only drives the chain and reads the database.
    const e = await fundedEscrow()
    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    await authorize(e, 'SELLER', freshAddress())
    // The payment is marked only after both parties authorized their payout address for the funded deposit.
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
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
    invalidate(block)
    await backInMempool('the spend back in the mempool', e, sent.txid)
    expect(await inNewProcess('reconcile', e.escrowId, e.ids.SELLER)).toMatchObject({ complete: false, txid: sent.txid, confirmations: 0 })
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'AppError', code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' }) // refused by the escrow rules (409, the escrow is closed), not by an outage
    expect(await counts()).toEqual(before)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid }) // no other spend

    reconsider(block)
    await backInChain('the spend confirmed again', e, sent.txid)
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
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'AppError', code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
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
    await authorize(e, 'BUYER', freshAddress())
    await authorize(e, 'SELLER', freshAddress())
    // The payment is marked only after both parties authorized their payout address for the funded deposit.
    await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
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
    invalidate(block)
    await backInMempool('the spend back in the mempool', e, sent.txid)
    expect(await inNewProcess('tick', e.escrowId)).toMatchObject(waiting)
    expect(await counts()).toEqual(before)
    expect(await outspend()).toMatchObject({ spent: true, txid: sent.txid }) // still the recorded spend, no other

    reconsider(block)
    await backInChain('the spend confirmed again', e, sent.txid)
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
    const payout = freshAddress()
    await authorize(e, 'BUYER', payout)
    // The seller authorizes its own address too, so a refund attempt is refused by the dispute rule, not by a missing address.
    await authorize(e, 'SELLER', freshAddress())
    // The payment is marked only after both parties authorized their payout address for the funded deposit.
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
    const refundRefused = { refused: true, by: 'AppError', code: 'GEN2_COOPERATIVE_SPEND_DISPUTED' } // no cooperative spend during a dispute

    // From the last signature on, every node step runs in its own process that starts from nothing and exits.
    const sent = await inNewProcess('sign', e.escrowId, OPERATORS[2], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_3'))
    expect(sent).toMatchObject({ complete: false, sent: true })
    await backInMempool('the spend in the mempool', e, sent.txid)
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
    expect(await inNewProcess('refund', e.escrowId, e.ids.SELLER)).toMatchObject({ refused: true, by: 'AppError', code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    expect(await counts()).toEqual({ status: 'COMPLETED', events: before.events + 1, broadcasts: 1 })
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid })
    await confirmedPayout(sent.txid, r)
    console.log(`[gen2] one escrow, dispute to payout: ruling RELEASE -> ${sent.txid}, closed once at 3, its lost projection recovered by a new process`)
    console.log('REGTEST GEN2 SAME ESCROW DISPUTE TO PAYOUT: PASS')
  })

  it("G2-L: a buyer who signed the deposit's refund cannot mark the payment (409, nothing written); concurrently exactly one of the two is recorded", async () => {
    const setup = async () => {
      const e = await fundedEscrow()
      await authorize(e, 'SELLER', freshAddress())
      await authorize(e, 'BUYER', freshAddress())
      const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.BUYER, 'REFUND', true)
      return { e, buyerSigns: () => spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND', true) }
    }
    const buyerSigs = (id: string) => prisma.gen2SpendSignature.count({ where: { escrowId: id, role: 'BUYER' } })
    // 1) The buyer signed the refund (the seller did not): the mark is refused with its own code; nothing written, no event.
    const a = await setup()
    expect(await a.buyerSigns()).toMatchObject({ complete: false })
    const events = await prisma.escrowEvent.count({ where: { escrowId: a.e.escrowId } })
    await expect(escrowService.markPaymentSent(a.e.escrowId, a.e.ids.BUYER)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNED_BY_BUYER' })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: a.e.escrowId } })).status).toBe('FUNDS_LOCKED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: a.e.escrowId } })).toBe(events)
    // A dispute still opens.
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    await expect(getDisputeService().raiseDispute(a.e.tradeId, a.e.ids.BUYER, 'gen-2 regtest: paid after signing the refund')).resolves.toBeTruthy()
    // 2) Both at once, behind a DETERMINISTIC barrier: a session holds the escrow's lock (the one both take) until both calls
    // wait on it. A signature recorded outside that lock never waits, so the barrier fails by construction, not by timing.
    // Exactly one wins; a mark that won leaves no buyer refund signature recorded.
    const b = await setup()
    const { Client } = require('pg')
    const barrier = new Client({ connectionString: process.env.DATABASE_URL }); await barrier.connect()
    let sig!: PromiseSettledResult<any>, mark!: PromiseSettledResult<any>
    try {
      await barrier.query('BEGIN'); await barrier.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [b.e.escrowId])
      const pid = (await barrier.query('SELECT pg_backend_pid() AS p')).rows[0].p
      const fired = Promise.allSettled([b.buyerSigns(), escrowService.markPaymentSent(b.e.escrowId, b.e.ids.BUYER)])
      let waiting = 0
      for (let i = 0; i < 1200 && waiting < 2; i++) { // 60 s: the signature first re-reads the deposit depth on the chain
        waiting = Number((await barrier.query(`SELECT count(*)::int AS n FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted AND l.pid <> $1`, [pid])).rows[0].n)
        if (waiting < 2) await new Promise((r) => setTimeout(r, 50))
      }
      if (waiting < 2) throw new Error(`barrier not real: only ${waiting} of 2 calls waiting on the escrow lock after 60 s`)
      await barrier.query('COMMIT')
      ;[sig, mark] = await fired
    } finally { await barrier.query('ROLLBACK').catch(() => undefined); await barrier.end().catch(() => undefined) }
    console.log(`[gen2] G2-L race: signature ${sig.status}, mark ${mark.status}`)
    expect([sig.status, mark.status].filter((x) => x === 'fulfilled')).toHaveLength(1)
    expect(await buyerSigs(b.e.escrowId)).toBe(mark.status === 'fulfilled' ? 0 : 1)
    // Both waited on the lock past their own checks: a losing refund signature is refused under it, with its own code.
    if (mark.status === 'fulfilled') expect((sig as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    console.log('REGTEST GEN2 REFUND SIGNED BLOCKS THE MARK: PASS')
  })

  // G2-I (janela pesada): inserir antes do fechamento final do describe em tests/regtest/gen2.regtest.ts, na base do
  // piso (local/gen2-floor). DECLARADO: a taxa de rede vem do shim (market.feeRate); operadores e decisão com chaves de
  // teste em processo (seed 0x53); assinaturas por signSpend em processo.
  // One path per jest run (RAM window): -t "G2-I BILATERAL" | "G2-I BUYER_WITH_QUORUM" | "G2-I SELLER_WITH_QUORUM".
  it.each([
    { path: 'BILATERAL', kind: 'RELEASE', favoured: 'BUYER', terminal: 'COMPLETED' },
    { path: 'BUYER_WITH_QUORUM', kind: 'RELEASE', favoured: 'BUYER', terminal: 'COMPLETED' },
    { path: 'SELLER_WITH_QUORUM', kind: 'REFUND', favoured: 'SELLER', terminal: 'REFUNDED' },
  ] as const)('G2-I $path: a fee peak proposes and sends nothing, with the same limits; back within them, one spend across a restart, mined, closed once', async (c) => {
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const { gen2StepsFor } = require('../../src/modules/open-settlement/gen2-steps.service')
    const { resetGen2FeeEstimateCache } = require('../../src/modules/open-settlement/gen2-floor')
    const rulingKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key (test only)
    const arbiterRef = Buffer.from(rulingKey.publicKey).toString('hex')
    const ruler = (await prisma.user.findUnique({ where: { publicKey: arbiterRef } })) ?? (await prisma.user.create({ data: { id: `gen2-regtest-ruler-${randomBytes(4).toString('hex')}`, publicKey: arbiterRef, displayName: 'Gen-2 Regtest Authority' } }))
    const caps = { maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500 }
    const setRate = (rate: number) => { market.feeRate = rate; resetGen2FeeEstimateCache() }
    {
      setRate(SHIM_FEE_SATS_PER_VBYTE)
      // 30,000 sats: above the floor at 2 sat/vB, and at 12 sat/vB (under the 25 cap) every path's fee passes 5% of it.
      const e = await fundedEscrow(30_000)
      await authorize(e, c.favoured, freshAddress())
      if (c.kind === 'RELEASE') {
        // The payment is marked only after both parties authorized their payout address for the funded deposit.
        await authorize(e, 'SELLER', freshAddress())
        await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
      }
      const cooperative = c.path === 'BILATERAL'
      if (!cooperative) {
        const dispute = await getDisputeService().raiseDispute(e.tradeId, e.ids.BUYER, 'gen-2 regtest fee peak')
        const issuedAt = new Date().toISOString()
        const decision = signAuthorityDecision({ disputeId: dispute.id, escrowId: e.escrowId, appealRound: 0, authorityId: ruler.id, outcome: c.kind, buyerBps: null, issuedAt, version: 2, outpoint: `${e.funded.txid}:${e.funded.vout}` }, rulingKey.secretKey)
        await getDisputeService().resolveDispute(dispute.id, ruler.id, c.kind, undefined, undefined, undefined, decision, issuedAt, 2)
      }
      const requester = cooperative ? e.ids.SELLER : OPERATORS[0]
      const request = () => (cooperative ? spend.gen2SpendRequestFor(e.escrowId, requester, c.kind) : spend.gen2SpendRequestFor(e.escrowId, requester))
      const nothingRecorded = async () => {
        expect(await prisma.gen2SpendPlan.count({ where: { escrowId: e.escrowId } })).toBe(0)
        expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(0)
        await unspent(e)
      }

      // (a) above the rate cap: no plan, nothing sent, the same limits, the steps say why.
      setRate(30)
      const above = await request().catch((x: unknown) => x)
      // The rate refusal names the rate limit only (the proportional limit is checked once the rate fits; finding recorded).
      expect(above).toMatchObject({ statusCode: 409, code: 'GEN2_FEE_RATE_ABOVE_CAP', details: [expect.objectContaining({ feeRateSatPerVb: 30, maxFeeRateSatPerVb: 25, nothingSent: true })] })
      expect(await gen2StepsFor(e.escrowId, e.ids[c.favoured])).toMatchObject({ spend: null, spendFee: { path: c.path, state: 'GEN2_FEE_RATE_ABOVE_CAP', nothingSent: true } })
      await nothingRecorded()
      console.log(`[gen2] G2-I ${c.path} at 30 sat/vB: ${JSON.stringify((above as any).details[0])}`)

      // (b) under the rate cap but above 5% of the amount (1,500 sats at 12 sat/vB on every path).
      {
        setRate(12)
        const tooHigh = await request().catch((x: unknown) => x)
        expect(tooHigh).toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', details: [expect.objectContaining({ ...caps, nothingSent: true })] })
        expect((tooHigh as any).details[0].breakEvenFeeRateSatPerVb ?? (tooHigh as any).details[0].neverFits).toBeDefined()
        await nothingRecorded()
        console.log(`[gen2] G2-I ${c.path} at 12 sat/vB: ${JSON.stringify((tooHigh as any).details[0])}`)
      }

      // (c) back within the limits: one plan; the last signature in a new node process (a restart between plan and send).
      setRate(SHIM_FEE_SATS_PER_VBYTE)
      const r = await request()
      expect(r).toMatchObject({ path: c.path, ...caps })
      const sig = (role: Role) => signSpend(r.psbt, r.path, e.accounts, role)
      if (cooperative) {
        await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, sig('BUYER'), 'RELEASE')
      } else {
        await spend.submitGen2SpendSignature(e.escrowId, e.ids[c.favoured], sig(c.favoured))
        await spend.submitGen2SpendSignature(e.escrowId, OPERATORS[0], sig('ARBITER_1'))
      }
      await unspent(e)
      const last = cooperative
        ? inNewProcess('sign', e.escrowId, e.ids.SELLER, sig('SELLER'), 'RELEASE')
        : inNewProcess('sign', e.escrowId, OPERATORS[2], sig('ARBITER_3'))
      const done = await minedPayout(e, last, e.ids[c.favoured], c.terminal, r)

      // (d) a new peak after the send: nothing is proposed or sent again; the steps no longer report a spend fee.
      setRate(30)
      await request().catch(() => null)
      expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
      expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe(c.terminal)
      expect(await gen2StepsFor(e.escrowId, e.ids[c.favoured])).toMatchObject({ spend: { txid: done.txid }, spendFee: null })
      console.log(`[gen2] G2-I ${c.path}: ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    }
    setRate(SHIM_FEE_SATS_PER_VBYTE)
    console.log(`REGTEST GEN2 FEE PEAK (G2-I ${c.path}): PASS`)
  })

  // G2-R (heavy window): the cooperative refund with the funds locked. DECLARED: regtest, test keys, the fee from the shim
  // (2 sat/vB); the EXPIRED state is written straight to the throwaway database (no expiry timer on the candidate).
  it.each(['FUNDS_LOCKED', 'EXPIRED'] as const)('G2-R %s: a cooperative refund needs both parties; one signature moves nothing; the miner fee comes out of the amount; mined, closed once', async (state) => {
    market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    const e = await fundedEscrow(30_000)
    if (state === 'EXPIRED') await prisma.escrow.update({ where: { id: e.escrowId }, data: { status: 'EXPIRED' } })
    const payout = freshAddress()
    await authorize(e, 'SELLER', payout)
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.BUYER, 'RELEASE')).rejects.toThrow(/cooperative RELEASE needs/)
    await expect(spend.gen2SpendRequestFor(e.escrowId, OPERATORS[0], 'REFUND')).rejects.toThrow() // no operator path without a ruling
    // The fee peak on the cooperative refund (the G2-I paths are release, ruled release, ruled refund): nothing planned or sent.
    const { resetGen2FeeEstimateCache } = require('../../src/modules/open-settlement/gen2-floor')
    const setRate = (rate: number) => { market.feeRate = rate; resetGen2FeeEstimateCache() }
    const plans = () => prisma.gen2SpendPlan.count({ where: { escrowId: e.escrowId } })
    setRate(30)
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_RATE_ABOVE_CAP', details: [expect.objectContaining({ maxFeeRateSatPerVb: 25, nothingSent: true })] })
    setRate(12)
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', details: [expect.objectContaining({ maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, nothingSent: true })] })
    expect(await plans()).toBe(0)
    setRate(SHIM_FEE_SATS_PER_VBYTE)
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')
    expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
    // Repeating the request, by either party, is the same plan: same transaction, same PSBT, one plan row.
    for (const by of [e.ids.SELLER, e.ids.BUYER]) expect(await spend.gen2SpendRequestFor(e.escrowId, by, 'REFUND')).toMatchObject({ txid: r.txid, psbt: r.psbt })
    expect(await plans()).toBe(1)
    // The buyer is inert: the seller's signature alone sends nothing, and repeating it changes nothing.
    const sellerSig = signSpend(r.psbt, r.path, e.accounts, 'SELLER')
    for (let i = 0; i < 2; i++) expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, sellerSig, 'REFUND')).toMatchObject({ complete: false })
    await unspent(e)
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(0)
    expect(await plans()).toBe(1)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe(state)
    const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND'), e.ids.SELLER, 'REFUNDED', r)
    expect(Number(r.destination.amountSats) + Number(r.feeSats)).toBe(30_000) // the seller receives T minus the miner fee; no other output
    // After the send: the request and both signatures repeated create no other plan, broadcast or transaction.
    // Once closed, a new request is refused by the escrow's status (REFUNDED): no plan is proposed again.
    await expect(spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')).rejects.toThrow(/not REFUNDED/)
    // A signature naming the kind is refused the same way; one without it re-drives the recorded spend: same txid, closed.
    await expect(spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, sellerSig, 'REFUND')).rejects.toThrow(/not REFUNDED/)
    await expect(spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND')).rejects.toThrow(/not REFUNDED/)
    expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'))).toMatchObject({ complete: true, status: 'REFUNDED', txid: done.txid })
    await mine(1)
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
    expect(await plans()).toBe(1)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: done.txid })
    const atPayout = JSON.parse(await esplora(`/address/${payout}/utxo`)) as { txid: string }[]
    expect(atPayout.map((u) => u.txid)).toEqual([done.txid]) // exactly one output ever paid the seller's address
    expect(JSON.parse(cli('getrawmempool'))).toEqual([]) // no other spend waiting either
    console.log(`[gen2] G2-R ${state}: ${e.funded.txid}:${e.funded.vout} -> ${done.txid} (fee ${r.feeSats}, net ${r.destination.amountSats})`)
    console.log(`REGTEST GEN2 REFUND (G2-R ${state}): PASS`)
  })

  /** The release reorg sweeper turned off on this node for the scenario, restored after it (the product reads the flag per call). */
  async function withReleaseSweeperOff(fn: () => Promise<void>) {
    const features = require('../../src/config').config.features
    features.multisigReleaseReorgSweeper = false
    try { await fn() } finally { features.multisigReleaseReorgSweeper = true }
  }
  const reservationOf = async (tradeId: string) => {
    const t = await prisma.trade.findUniqueOrThrow({ where: { id: tradeId }, select: { tradeIntentId: true } })
    return ((await prisma.$queryRaw`SELECT state, "releaseKind" FROM offer_capacity_reservations WHERE "tradeIntentId" = ${t.tradeIntentId}`) as unknown[])[0]
  }

  // G2-LATE (heavy window): a deposit that arrives after the trade closed. DECLARED: regtest, test keys, the fee from the shim.
  // The trade closes while its escrow is still CREATED (the offer capacity stays reserved); with the release reorg sweeper off,
  // the cooperative refund returns the deposit to the seller.
  it('G2-LATE: a deposit sent after the trade closed returns to the seller through the cooperative refund with the release reorg sweeper off, mined, closed once; the offer capacity stays reserved', async () => {
    market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    const e = await fundedEscrow(30_000, undefined, async (tradeId, sellerId) => {
      await tradeService.updateStatus(tradeId, 'CANCELLED', sellerId)
      expect(await reservationOf(tradeId)).toEqual({ state: 'RESERVED', releaseKind: null })
    })
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status).toBe('CANCELLED')
    expect(await reservationOf(e.tradeId)).toEqual({ state: 'RESERVED', releaseKind: null })
    await withReleaseSweeperOff(async () => {
      expect(gate.gen2CreationOpen()).toBe(false)
      const payout = freshAddress()
      await authorize(e, 'SELLER', payout)
      const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND')
      expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
      expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'REFUND')).toMatchObject({ complete: false })
      await unspent(e)
      const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND'), e.ids.SELLER, 'REFUNDED', r)
      expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: done.txid })
      expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
      console.log(`[gen2] G2-LATE: ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    })
    console.log('REGTEST GEN2 LATE DEPOSIT REFUND (G2-LATE): PASS')
  })

  // G2-OFF (heavy window): an escrow created while the release reorg sweeper was on keeps its exits once it is turned off.
  // DECLARED: regtest, test keys, the fee from the shim. Only admission of NEW escrows closes.
  it('G2-OFF: with the release reorg sweeper off, an existing escrow keeps its exits: admission is closed, the recovery files are produced and recorded for both parties, the cooperative release pays the buyer, mined, closed once', async () => {
    market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    const e = await fundedEscrow(30_000)
    await withReleaseSweeperOff(async () => {
      expect(gate.gen2CreationOpen()).toBe(false)
      expect(() => gate.assertGen2CreationOpen()).toThrow(/needs the release reorg sweeper/)
      const sdk = require('../../packages/sails-sdk/src/modules/gen2-spend')
      const steps = require('../../src/modules/open-settlement/gen2-steps.service')
      const { policy } = await gen2.loadPolicyEscrow(e.escrowId)
      const funded = { txid: e.funded.txid, vout: e.funded.vout, amountSats: 30_000n }
      for (const role of ['BUYER', 'SELLER'] as const) {
        expect(sdk.gen2RecoveryFile(policy, 'regtest', role, funded, e.escrowId)).toBeTruthy()
        expect(await steps.recordGen2RecoveryFile(e.escrowId, role, e.ids[role], { txid: e.funded.txid, vout: e.funded.vout })).toMatchObject({ recoveryFile: 'generated', created: true })
      }
      const payout = freshAddress()
      await authorize(e, 'BUYER', payout)
      await authorize(e, 'SELLER', freshAddress())
      await escrowService.markPaymentSent(e.escrowId, e.ids.BUYER)
      const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'RELEASE')
      expect(r).toMatchObject({ path: 'BILATERAL', destination: { role: 'BUYER', address: payout } })
      expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'RELEASE')).toMatchObject({ complete: false })
      await unspent(e)
      const done = await minedPayout(e, spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'RELEASE'), e.ids.BUYER, 'COMPLETED', r)
      expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
      console.log(`[gen2] G2-OFF: ${e.funded.txid}:${e.funded.vout} -> ${done.txid}`)
    })
    console.log('REGTEST GEN2 SWEEPER OFF EXITS (G2-OFF): PASS')
  })

  // G2-DH (heavy window): a dispute without cooperation, through the HTTP routes with sessions. DECLARED: regtest, test keys,
  // the fee from the shim; the ruling key (seed 0x53) and the three operators are simulated in this process; signatures are
  // computed here as a signer app would; the restart is the last signature sent by a new node process (gen2-node.ts).
  it.each([
    { d: 'D1', opener: 'SELLER', ruling: 'REFUND', favoured: 'SELLER', loser: 'BUYER', path: 'SELLER_WITH_QUORUM', terminal: 'REFUNDED', tradeStatus: 'CANCELLED' },
    { d: 'D2', opener: 'BUYER', ruling: 'RELEASE', favoured: 'BUYER', loser: 'SELLER', path: 'BUYER_WITH_QUORUM', terminal: 'COMPLETED', tradeStatus: 'COMPLETED' },
  ] as const)('G2-DH $d: over HTTP, $opener opens with the other party inert, the ruling key decides $ruling, the favoured party plus two operators execute across a restart, mined, closed once', async (c) => {
    market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    if (!httpApp) {
      const { buildApp } = require('../../src/app')
      httpApp = await buildApp({ registerSwaggerUi: false })
      await httpApp.ready()
    }
    const { redis } = require('../../src/common/redis')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const call = async (method: 'GET' | 'POST', url: string, by: string, payload?: object) => {
      const token = `g2dh-${randomBytes(12).toString('hex')}`
      await redis.set(`auth:session:${token}`, by, 'EX', 600)
      const res = await httpApp.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) })
      return { status: res.statusCode, body: res.json() }
    }
    const e = await fundedEscrow(30_000)
    const g2 = `/v1/settlement/gen2/escrows/${e.escrowId}`
    const payout = freshAddress()
    const authorizeFavoured = async () => {
      const asked = await call('POST', `${g2}/destination-request`, e.ids[c.favoured], { role: c.favoured, address: payout })
      expect(asked.status).toBe(200)
      const toSign = btc.gen2DestinationRequest({ network: 'regtest', escrowId: e.escrowId, role: c.favoured, funded: e.funded, address: payout }, e.escrow).toSign
      expect((await call('POST', `${g2}/destination`, e.ids[c.favoured], { role: c.favoured, address: payout, signature: signProof(toSign, e.escrow, e.accounts, c.favoured) })).status).toBe(201)
    }
    if (c.d === 'D2') {
      // The payment mark needs both payout addresses, and an address is write-once: D2 gives them before the mark.
      await authorizeFavoured()
      await authorize(e, c.loser, freshAddress())
      expect((await call('POST', `/v1/settlement/escrow/${e.escrowId}/payment-sent`, e.ids.BUYER, {})).status).toBe(200)
    }
    const opened = await call('POST', `/v1/settlement/escrow/${e.escrowId}/dispute`, e.ids[c.opener], { reason: `gen-2 regtest ${c.d}: the other party does not answer` })
    expect(opened.status).toBe(200)
    const disputeId = opened.body.data.id

    const pair = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId }, include: { commitmentPair: true } })
    const arbiterRef = (pair.commitmentPair.arbitration as { arbiterRef: string }).arbiterRef
    const rulingKey = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key (test only)
    const ruler = await prisma.user.findUniqueOrThrow({ where: { publicKey: arbiterRef } })
    expect(opened.body.data.arbiterId).toBe(ruler.id)
    const issuedAt = new Date().toISOString()
    const decide = (outpoint: string) => signAuthorityDecision({ disputeId, escrowId: e.escrowId, appealRound: 0, authorityId: ruler.id, outcome: c.ruling, buyerBps: null, issuedAt, version: 2, outpoint }, rulingKey.secretKey)
    const resolve = (outpoint: string, by = ruler.id) => call('POST', `/v1/settlement/disputes/${disputeId}/resolve`, by, { ruling: c.ruling, authoritySignature: decide(outpoint), authorityIssuedAt: issuedAt, authorityDecisionVersion: 2 })
    expect((await resolve(`${e.funded.txid}:${e.funded.vout}`, e.ids[c.opener])).status).toBe(403) // a party cannot rule
    expect((await resolve(`${e.funded.txid}:${e.funded.vout + 1}`)).status).toBe(403) // another outpoint
    expect((await call('POST', `/v1/settlement/disputes/${disputeId}/appeal`, e.ids[c.loser], { reason: 'no' })).status).toBeGreaterThanOrEqual(400) // no appeal
    expect((await resolve(`${e.funded.txid}:${e.funded.vout}`)).status).toBe(200)

    if (c.d !== 'D2') await authorizeFavoured()

    expect((await call('POST', `${g2}/spend-request`, e.ids[c.loser], {})).status).toBe(403) // the losing party signs nothing
    const req = await call('POST', `${g2}/spend-request`, OPERATORS[0], {})
    expect(req.status).toBe(200)
    const r = req.body.data
    expect(r).toMatchObject({ kind: c.ruling, path: c.path, destination: { role: c.favoured, address: payout }, decision: { arbiterRef } })
    const signed = { favoured: signSpend(r.psbt, r.path, e.accounts, c.favoured), op1: signSpend(r.psbt, r.path, e.accounts, 'ARBITER_1') }
    expect((await call('POST', `${g2}/spend-signature`, e.ids[c.favoured], { psbt: signed.favoured })).body.data).toMatchObject({ complete: false })
    expect((await call('POST', `${g2}/spend-signature`, OPERATORS[0], { psbt: signed.op1 })).body.data).toMatchObject({ complete: false })
    await unspent(e)
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(0)

    const sent = await inNewProcess('sign', e.escrowId, OPERATORS[1], signSpend(r.psbt, r.path, e.accounts, 'ARBITER_2'))
    expect(sent).toMatchObject({ complete: false, sent: true })
    const redrive = async () => (await call('POST', `${g2}/spend-signature`, e.ids[c.favoured], { psbt: signed.favoured })).body.data
    await backInMempool('the spend in the mempool', e, sent.txid)
    expect(await redrive()).toMatchObject({ complete: false, txid: sent.txid, confirmations: 0 })
    await mine(2)
    expect(await redrive()).toMatchObject({ complete: false, txid: sent.txid, confirmations: 2 })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('DISPUTED') // waiting for confirmation
    await mine(1)
    expect(await redrive()).toMatchObject({ complete: true, status: c.terminal, txid: sent.txid })
    await waitFor(`the trade ${c.tradeStatus}`, async () => ((await prisma.trade.findUniqueOrThrow({ where: { id: e.tradeId } })).status === c.tradeStatus ? true : undefined))
    await confirmedPayout(sent.txid, r)

    // After the close: the losing party's cooperative attempt and a repeat change nothing.
    expect((await call('POST', `${g2}/spend-request`, e.ids[c.loser], { kind: c.ruling === 'RELEASE' ? 'REFUND' : 'RELEASE', cooperative: true })).status).toBeGreaterThanOrEqual(400)
    expect(await redrive()).toMatchObject({ txid: sent.txid })
    expect(await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })).toBe(1)
    expect(await prisma.escrowEvent.count({ where: { escrowId: e.escrowId, toStatus: c.terminal } })).toBe(1)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid: sent.txid })
    expect((await call('GET', `${g2}/steps`, e.ids[c.favoured])).status).toBe(200)
    console.log(`[gen2] G2-DH ${c.d}: ${e.funded.txid}:${e.funded.vout} -> ${sent.txid} (fee ${r.feeSats}, net ${r.destination.amountSats})`)
    console.log(`REGTEST GEN2 DISPUTE HTTP (G2-DH ${c.d}): PASS`)
  })

  // G2-REC (heavy window): recovery without the Sails node. After the deposit, the two parties keep only their recovery
  // files, their own wallets and their own Bitcoin node; nothing below calls the Sails node until it comes back at the end.
  // DECLARED: regtest, test keys, a fixed 2 sat/vB fee (regtest has no estimate), the parties' wallets simulated here.
  it('G2-REC: without the Sails node, both parties open their recovery files against their own node, sign and send the refund themselves; the node coming back is recorded, not assumed', async () => {
    const sdk = require('../../packages/sails-sdk/src/modules/gen2-spend')
    const e = await fundedEscrow(30_000)
    const { policy } = await gen2.loadPolicyEscrow(e.escrowId)
    const funded = { txid: e.funded.txid, vout: e.funded.vout, amountSats: 30_000n }
    const files = { SELLER: sdk.gen2RecoveryFile(policy, 'regtest', 'SELLER', funded, e.escrowId), BUYER: sdk.gen2RecoveryFile(policy, 'regtest', 'BUYER', funded, e.escrowId) }
    const broadcastsBefore = await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })

    // ---- From here the Sails node is gone: own node only. ----
    // The own node runs without -txindex: a confirmed transaction is read from its block.
    // shortcut: searches only the last 50 blocks, enough for this scenario; a long-lived node would keep -txindex.
    const rawTx = (txid: string): { vout: { scriptPubKey: { hex: string; address: string }; value: number }[] } | null => {
      try { return JSON.parse(cli('getrawtransaction', txid, 'true')) } catch { /* not in the mempool */ }
      let hash: string | undefined = cli('getbestblockhash')
      for (let i = 0; i < 50 && hash; i++) {
        const block = JSON.parse(cli('getblock', hash, '1')) as { tx: string[]; previousblockhash?: string }
        if (block.tx.includes(txid)) return JSON.parse(cli('getrawtransaction', txid, 'true', hash))
        hash = block.previousblockhash
      }
      return null
    }
    const readOutput = async (txid: string, vout: number) => {
      const raw = rawTx(txid)
      if (!raw) return null
      const o = raw.vout[vout]
      if (!o) return null
      return { scriptHex: o.scriptPubKey.hex, valueSats: BigInt(Math.round(o.value * 1e8)), spent: cli('gettxout', txid, String(vout)) === '' }
    }
    const open = (role: 'SELLER' | 'BUYER', text = files[role], xpub = e.accounts[role].publicExtendedKey) => sdk.openGen2RecoveryFile(text, { network: 'regtest', ownXpub: xpub, readOutput })
    const opened = { SELLER: await open('SELLER'), BUYER: await open('BUYER') }
    expect(opened.SELLER).toMatchObject({ ok: true, escrowId: e.escrowId, role: 'SELLER' })
    expect(opened.BUYER).toMatchObject({ ok: true, escrowId: e.escrowId, role: 'BUYER' })
    expect(await open('SELLER', files.SELLER, e.accounts.BUYER.publicExtendedKey)).toMatchObject({ ok: false }) // not the opener's key at that role
    expect(await open('SELLER', files.SELLER.replace('"vout":0', '"vout":1'))).toMatchObject({ ok: false, reason: 'the file is corrupted' })

    const payout = freshAddress()
    const feeSats = BigInt(2 * sdk.gen2PathVsizeBound('BILATERAL'))
    const req = { funded, path: 'BILATERAL', outputs: [{ address: payout, valueSats: 30_000n - feeSats }], maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500 }
    const psbt = sdk.gen2SpendPsbt(policy, 'regtest', req)
    const bySeller = bitcoin.Psbt.fromBase64(signSpend(psbt, 'BILATERAL', e.accounts, 'SELLER'), { network })
    const byBuyer = bitcoin.Psbt.fromBase64(signSpend(psbt, 'BILATERAL', e.accounts, 'BUYER'), { network })
    expect(() => sdk.finalizeGen2Psbt(bySeller.toBase64(), policy, 'regtest', req)).toThrow(/not enough signatures/) // one party alone moves nothing
    const hex = sdk.finalizeGen2Psbt(bySeller.combine(byBuyer).toBase64(), policy, 'regtest', req)
    const txid = cli('sendrawtransaction', hex)
    await mine(3)
    expect(await open('SELLER')).toMatchObject({ ok: false, reason: 'this escrow was already spent' })
    const tx = rawTx(txid)!
    expect(tx.vout).toHaveLength(1)
    expect(tx.vout[0]).toMatchObject({ scriptPubKey: { address: payout } })
    expect(Math.round(tx.vout[0].value * 1e8)).toBe(30_000 - Number(feeSats))

    // ---- The Sails node comes back. Recorded as observed (the spend it did not plan), not assumed. ----
    const observed: Record<string, unknown> = {}
    const probe = async (k: string, f: () => Promise<unknown>) => { try { observed[k] = await f() } catch (x) { observed[k] = { refused: (x as Error).constructor.name, error: String((x as Error).message).slice(0, 200) } } }
    await probe('status', async () => (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status)
    await probe('steps', async () => { const st = await (require('../../src/modules/open-settlement/gen2-steps.service').gen2StepsFor(e.escrowId, e.ids.SELLER)); return { spend: st.spend ?? null, spendFee: st.spendFee ?? null, depositChain: st.depositChain ?? null } })
    await probe('spendRequest', () => spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND').then((r: any) => ({ txid: r.txid, path: r.path })))
    await probe('reconcileAfterRequest', () => spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, 'node is back'))
    await probe('statusAfter', async () => (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status)
    observed.broadcasts = await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } })
    console.log(`[gen2] G2-REC: ${e.funded.txid}:${e.funded.vout} -> ${txid} (fee ${feeSats}, net ${30_000n - feeSats}), sent without the Sails node`)
    console.log(`[gen2] G2-REC node back (observed): ${JSON.stringify(observed, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
    // Only what must hold whatever the node does: it sent nothing of its own, and no second spend of the outpoint exists.
    expect(broadcastsBefore).toBe(0)
    expect(JSON.parse(await esplora(`/tx/${e.funded.txid}/outspend/${e.funded.vout}`))).toMatchObject({ spent: true, txid })
    console.log('REGTEST GEN2 RECOVERY WITHOUT NODE (G2-REC): PASS')
  })

  it("G2-W: while the payment window is open, the seller's signature on the cooperative refund is refused (409 GEN2_PAYMENT_WINDOW_OPEN) and nothing is written", async () => {
    const { gen2PaymentWindow } = require('../../src/modules/open-settlement/gen2-window')
    const e = await fundedEscrow()
    const payout = freshAddress()
    await authorize(e, 'SELLER', payout)
    await authorize(e, 'BUYER', freshAddress()) // both: the window starts
    const win = await gen2PaymentWindow(e.escrowId)
    expect(win).toMatchObject({ minutes: 30, open: true })
    const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND', true)
    expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
    const written = async () => ({
      signatures: await prisma.gen2SpendSignature.count({ where: { escrowId: e.escrowId } }),
      broadcasts: await prisma.gen2SpendBroadcast.count({ where: { escrowId: e.escrowId } }),
      events: await prisma.escrowEvent.count({ where: { escrowId: e.escrowId } }),
    })
    const before = await written()
    expect(before).toMatchObject({ signatures: 0, broadcasts: 0 })
    await expect(spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'REFUND', true))
      .rejects.toMatchObject({ statusCode: 409, code: 'GEN2_PAYMENT_WINDOW_OPEN', details: { endsAt: win.endsAt.toISOString() } })
    expect(await written()).toEqual(before) // refused, nothing recorded
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrowId } })).status).toBe('FUNDS_LOCKED')
    await unspent(e)
    console.log('REGTEST GEN2 SELLER REFUND REFUSED WHILE THE WINDOW IS OPEN (G2-W): PASS')
  })

  // Own timeout: it may wait for the rest of the 15-minute window "G2-J setup" opened, beyond jest.setTimeout's 10 minutes.
  it("G2-J: once the payment window ran out, a cooperative refund and the buyer's late payment mark on the same deposit: exactly one wins, in either order and concurrently", async () => {
    expect(lateRefund).toHaveLength(3) // "G2-J setup" ran
    const { gen2PaymentWindow } = require('../../src/modules/open-settlement/gen2-window')
    const dbNow = async () => ((await prisma.$queryRaw`SELECT clock_timestamp() AS t`) as { t: Date }[])[0].t.getTime()
    const ends = Math.max(...(await Promise.all(lateRefund.map(async ({ e }) => (await gen2PaymentWindow(e.escrowId)).endsAt.getTime() as number))))
    const left = ends - (await dbNow())
    console.log(`[gen2] G2-J: waiting ${Math.max(0, Math.ceil(left / 1000))} s for the payment windows to run out`)
    if (left > 0) await new Promise((r) => setTimeout(r, left + 2_000))
    for (const { e } of lateRefund) expect(await gen2PaymentWindow(e.escrowId)).toMatchObject({ minutes: 15, open: false })
    const setup = async ({ e, payout }: (typeof lateRefund)[number]) => {
      const r = await spend.gen2SpendRequestFor(e.escrowId, e.ids.SELLER, 'REFUND', true)
      expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: payout } })
      expect(await spend.submitGen2SpendSignature(e.escrowId, e.ids.SELLER, signSpend(r.psbt, r.path, e.accounts, 'SELLER'), 'REFUND', true)).toMatchObject({ complete: false })
      return { e, r, buyerSigns: () => spend.submitGen2SpendSignature(e.escrowId, e.ids.BUYER, signSpend(r.psbt, r.path, e.accounts, 'BUYER'), 'REFUND', true) }
    }
    const status = async (id: string) => (await prisma.escrow.findUniqueOrThrow({ where: { id } })).status
    const recorded = (id: string) => prisma.gen2SpendBroadcast.count({ where: { escrowId: id } })

    // 1) The refund is recorded first: the mark is refused while the spend waits for its confirmations, then it closes REFUNDED.
    const a = await setup(lateRefund[0])
    const sent = await a.buyerSigns()
    expect(sent).toMatchObject({ complete: false, sent: true })
    await expect(escrowService.markPaymentSent(a.e.escrowId, a.e.ids.BUYER)).rejects.toThrow(/complete spend recorded/)
    expect(await status(a.e.escrowId)).toBe('FUNDS_LOCKED')
    await minedPayout(a.e, Promise.resolve(sent), a.e.ids.SELLER, 'REFUNDED', a.r)

    // 2) The mark comes first: the buyer's refund signature is refused, nothing is recorded or sent, the deposit stays unspent.
    const b = await setup(lateRefund[1])
    await escrowService.markPaymentSent(b.e.escrowId, b.e.ids.BUYER)
    await expect(b.buyerSigns()).rejects.toThrow(/cooperative REFUND needs escrow/)
    await expect(b.buyerSigns()).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    expect(await status(b.e.escrowId)).toBe('PAYMENT_PENDING')
    expect(await prisma.gen2SpendSignature.count({ where: { escrowId: b.e.escrowId, role: 'BUYER' } })).toBe(0) // refused, not recorded
    expect(await recorded(b.e.escrowId)).toBe(0)
    await unspent(b.e)

    // 3) Both at once (Promise.all): exactly one wins and the escrow's state matches the winner.
    const c = await setup(lateRefund[2])
    const [mark, refund] = await Promise.allSettled([escrowService.markPaymentSent(c.e.escrowId, c.e.ids.BUYER), c.buyerSigns()])
    console.log(`[gen2] G2-J race: mark ${mark.status}, refund ${refund.status}`)
    expect([mark.status, refund.status].filter((x) => x === 'fulfilled')).toHaveLength(1)
    if (mark.status === 'fulfilled') {
      expect(await status(c.e.escrowId)).toBe('PAYMENT_PENDING')
      expect(await recorded(c.e.escrowId)).toBe(0)
      expect(await prisma.gen2SpendSignature.count({ where: { escrowId: c.e.escrowId, role: 'BUYER' } })).toBe(0) // the losing signature is not recorded
      await unspent(c.e)
    } else {
      expect(await status(c.e.escrowId)).toBe('FUNDS_LOCKED')
      expect(await recorded(c.e.escrowId)).toBe(1)
      await minedPayout(c.e, Promise.resolve((refund as PromiseFulfilledResult<any>).value), c.e.ids.SELLER, 'REFUNDED', c.r)
    }
    console.log('REGTEST GEN2 REFUND VS PAYMENT MARK: PASS')
  }, 1_200_000)
})
