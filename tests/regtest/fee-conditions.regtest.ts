// The operational miner-fee ceiling on a real regtest chain: the real MultisigProvider builds a refund at the market
// rate, the SDK signs it only against the wallet's own reference rate, and an escrow that waited is spent exactly once.
// The market rate is the shim's; the reference is a figure this test hands the SDK (the SDK does not fetch one).
import { randomBytes } from 'crypto'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { createExternalWallet } from './externalWallet'
import { cli, ESPLORA_URL, esplora, market, mine, startChain, startExplorer, synced, waitFor } from './stack'

const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.regtest

describe('BTC regtest: miner fee under network conditions', () => {
  jest.setTimeout(600_000)
  let explorer: Awaited<ReturnType<typeof startExplorer>>
  let wallet: ReturnType<typeof createExternalWallet>

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    process.env.MULTISIG_EXPLORER_API_URL = explorer.url
    process.env.MULTISIG_NETWORK = 'regtest'
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = randomBytes(32).toString('hex')
    process.env.TRUSTED_ARBITRATORS = 'regtest-harness-arbiter'
    wallet = createExternalWallet()
    await wallet.fund('0.01')
  })
  afterAll(async () => {
    await explorer?.close()
    await require('../../src/common/database').prisma.$disconnect()
  })

  /** A funded 2-of-3 escrow of exactly `sats`, and what the two parties need to refund the seller. */
  async function fundedEscrow(sats: number) {
    const { multisigProvider } = require('../../src/modules/open-settlement/multisig.provider')
    const tradeId = `regtest-fee-${randomBytes(8).toString('hex')}`
    const buyer = ECPair.makeRandom({ network })
    const seller = ECPair.makeRandom({ network })
    const buyerPubkey = Buffer.from(buyer.publicKey).toString('hex')
    const sellerPubkey = Buffer.from(seller.publicKey).toString('hex')
    const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress(tradeId, buyerPubkey, sellerPubkey)
    const txid = await wallet.pay(address, sats)
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${address}/utxo`)) as { txid: string }[]).some((u) => u.txid === txid) ? true : undefined)
    await mine(1)
    const locked = await multisigProvider.lockFunds({ tradeId, lockedAmount: (sats / 1e8).toFixed(8), buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, multisigAddr: address })
    const destination = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(seller.publicKey), network }).address!
    const escrow = {
      tradeId, buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, buyerId: 'buyer-id', sellerId: 'seller-id',
      txLockId: locked.txId, txLockVout: locked.vout, multisigAddr: address,
    }

    const { verifyAndSignWithinNetworkConditions } = require('../../packages/sails-sdk/src/modules/operational-fee')
    const { combineAndFinalizeEscrowPsbt } = require('../../packages/sails-sdk/src/modules/wallet-verification')
    /** The node builds at the market rate; each party judges it against `referenceFeeRate`. */
    async function judge(sign: (...args: unknown[]) => any) {
      const built = await multisigProvider.buildUnsignedRefund(escrow, destination)
      const value = BigInt(sats - built.minerFeeSats)
      const expected = {
        operation: 'REFUND', network: 'regtest', escrowId: tradeId,
        input: { txid: locked.txId, vout: locked.vout, value: BigInt(sats), multisigAddress: address },
        outputs: [{ address: destination, value }], minerFee: BigInt(built.minerFeeSats), threshold: 2,
        participantPubkeys: [buyerPubkey, sellerPubkey, arbiterPubkeyHex], requiredSigners: built.requiredSigners,
      }
      const results = [buyer, seller].map((key) => sign(built.psbtBase64, expected, built.requiredSigners, Buffer.from(key.privateKey!)))
      return { built, results }
    }
    const refund = (referenceFeeRate: number, confirmedDigest?: string) =>
      judge((...args) => verifyAndSignWithinNetworkConditions(...args, { referenceFeeRate, confirmedDigest }))
    const { verifyAndSignWithChainReadings, verifyAndSignWithSourceReading } = require('../../packages/sails-sdk/src/modules/chain-signing')
    const refundWithReadings = (readings: object) => judge((...args) => verifyAndSignWithChainReadings(...args, readings))
    const refundWithSource = (input: object) => judge((...args) => verifyAndSignWithSourceReading(...args, input))
    async function broadcast({ built, results }: Awaited<ReturnType<typeof refund>>): Promise<void> {
      const { txId, rawTxHex } = combineAndFinalizeEscrowPsbt(built.psbtBase64, results.map((r: any) => r.signedPsbtBase64), 'regtest')
      await esplora('/tx', { method: 'POST', body: rawTxHex })
      await mine(1)
      await synced()
      expect(await outspend()).toMatchObject({ spent: true, txid: txId })
      console.log(`[harness] refund ${sats} sats: tx=${txId} fee=${built.minerFeeSats}`)
    }
    const outspend = async () => JSON.parse(await esplora(`/tx/${locked.txId}/outspend/${locked.vout}`)) as { spent: boolean; txid?: string }
    return { refund, refundWithReadings, refundWithSource, broadcast, outspend }
  }

  /** Network, tip and hashes are read from the harness's node and Esplora; the fee estimates are simulated, as regtest has none. */
  async function readings() {
    await synced()
    const chain = JSON.parse(cli('getblockchaininfo')) as { chain: string; blocks: number; headers: number; initialblockdownload: boolean }
    const tipHeight = Number(await esplora('/blocks/tip/height'))
    const tipHash = (await esplora(`/block-height/${tipHeight}`)).trim()
    return {
      node: {
        network: chain.chain, synced: !chain.initialblockdownload && chain.blocks === chain.headers, targetBlocks: 3,
        feeRateSatPerVb: 10, tipHeight: chain.blocks, hashAtExplorerTip: cli('getblockhash', String(tipHeight)), readAt: new Date(),
      },
      explorer: { feeRateSatPerVb: 12, tipHeight, tipHash, readAt: new Date() },
    }
  }

  it('signs nothing on refused or missing readings, and spends once on agreeing ones', async () => {
    const escrow = await fundedEscrow(100_000)
    const { node, explorer } = await readings()
    const behind = explorer.tipHeight - 2
    const refusals: Array<[string, object, RegExp]> = [
      ['wrong network', { node: { ...node, network: 'main' }, explorer }, /another network/],
      // A real older view: Esplora's own hash two blocks back, which the node confirms at that height.
      ['source two blocks behind', {
        node: { ...node, hashAtExplorerTip: cli('getblockhash', String(behind)) },
        explorer: { ...explorer, tipHeight: behind, tipHash: (await esplora(`/block-height/${behind}`)).trim() },
      }, /lag of 2/],
      ['divergent hash at the same height', { node, explorer: { ...explorer, tipHash: cli('getblockhash', String(explorer.tipHeight - 1)) } }, /active chain/],
      ['node reading unavailable', { node: null, explorer }, /unavailable/],
      ['explorer reading unavailable', { node, explorer: null }, /unavailable/],
    ]
    for (const [name, input, reason] of refusals) {
      const { results } = await escrow.refundWithReadings(input)
      for (const result of results) expect({ name, ...result }).toMatchObject({ status: 'readingsRefused', reason: expect.stringMatching(reason) })
    }
    expect(await escrow.outspend()).toMatchObject({ spent: false })

    const agreed = await escrow.refundWithReadings(await readings())
    expect(agreed.results.map((r) => r.status)).toEqual(['signed', 'signed'])
    await escrow.broadcast(agreed)
    console.log('REGTEST CHAIN READINGS: PASS')
  })

  it('signs nothing on a refused or missing single-source reading, and spends once on a good one', async () => {
    const { readEsploraSource } = require('../../packages/sails-sdk/src/modules/esplora-reading')
    const escrow = await fundedEscrow(100_000)
    await synced()
    // The chain facts are the harness Esplora's own; only the fee is simulated, as regtest has no estimate.
    const simulatedFees = ((url: string, init?: RequestInit) =>
      String(url).endsWith('/fee-estimates') ? new Response(JSON.stringify({ '3': 10 })) : fetch(url, init)) as typeof fetch
    const real = await readEsploraSource(ESPLORA_URL, simulatedFees)
    expect(real).not.toBeNull()
    const reading = real as NonNullable<typeof real>
    const refusals: Array<[string, object, RegExp]> = [
      ['wrong network', { reading: { ...reading, genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f' } }, /another network/],
      ['source behind a block the wallet knows', { reading, minTipHeight: reading.tipHeight + 1 }, /behind a block/],
      ['tip is not its own chain at that height', { reading: { ...reading, hashAtTipHeight: cli('getblockhash', String(reading.tipHeight - 1)) } }, /own active chain/],
      ['tip block too old', { reading: { ...reading, tipTimestamp: reading.tipTimestamp - 4 * 3600 } }, /too old/],
      ['no usable fee', { reading: { ...reading, feeRateSatPerVb: 0 } }, /fee estimate/],
      ['reading unavailable', { reading: null }, /unavailable/],
    ]
    for (const [name, input, reason] of refusals) {
      const { results } = await escrow.refundWithSource(input)
      for (const result of results) expect({ name, ...result }).toMatchObject({ status: 'readingsRefused', reason: expect.stringMatching(reason) })
    }
    expect(await escrow.outspend()).toMatchObject({ spent: false })

    const agreed = await escrow.refundWithSource({ reading, minTipHeight: reading.tipHeight })
    expect(agreed.results.map((r: any) => r.status)).toEqual(['signed', 'signed'])
    await escrow.broadcast(agreed)
    console.log('REGTEST SINGLE SOURCE: PASS')
  })

  it('waits through a peak without spending, then spends once when the fee falls', async () => {
    const escrow = await fundedEscrow(100_000)

    market.feeRate = 100
    const peak = await escrow.refund(2)
    expect(peak.results.map((r) => r.status)).toEqual(['waitingForNetworkConditions', 'waitingForNetworkConditions'])
    // The peak is the wallet's own reading too: allowed by the rate, but above 10% of the input, so it asks.
    expect((await escrow.refund(100)).results[0]).toMatchObject({ status: 'confirmationRequired', feeSats: 16_400n })
    expect(await escrow.outspend()).toMatchObject({ spent: false })

    market.feeRate = 2
    const calm = await escrow.refund(2)
    expect(calm.results.map((r) => r.status)).toEqual(['signed', 'signed'])
    await escrow.broadcast(calm)
    await expect(escrow.refund(2)).rejects.toThrow(/already be spent/)
    console.log('REGTEST FEE CONDITIONS: 100000 PASS')
  })

  it('handles a small escrow: waits, asks above 10%, spends once after the confirmation', async () => {
    const escrow = await fundedEscrow(12_000)

    market.feeRate = 50
    expect((await escrow.refund(2)).results[0].status).toBe('waitingForNetworkConditions')

    market.feeRate = 10
    const asked = (await escrow.refund(10)).results[0]
    expect(asked).toMatchObject({ status: 'confirmationRequired', feeSats: 1_640n, inputSats: 12_000n })
    expect(await escrow.outspend()).toMatchObject({ spent: false })
    const confirmed = await escrow.refund(10, asked.digest)
    expect(confirmed.results.map((r) => r.status)).toEqual(['signed', 'signed'])
    await escrow.broadcast(confirmed)
    market.feeRate = 2
    console.log('REGTEST FEE CONDITIONS: 12000 PASS')
  })
})
