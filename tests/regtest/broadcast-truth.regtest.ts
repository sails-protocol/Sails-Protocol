// "Sent" means the source has the transaction. On a real regtest chain: a rejected broadcast is not a send, recovery
// rebroadcasts the same transaction, and a transaction a reorg removed is no longer reported as known.
import { randomBytes } from 'crypto'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { createExternalWallet } from './externalWallet'
import { cli, esplora, mine, startChain, startExplorer, synced, waitFor } from './stack'

const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.regtest
const address = (key: { publicKey: Uint8Array }) => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network }).address!

describe('BTC regtest: a broadcast is only "sent" when the source has the transaction', () => {
  jest.setTimeout(600_000)
  let explorer: Awaited<ReturnType<typeof startExplorer>>
  let wallet: ReturnType<typeof createExternalWallet>

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    // Set before the product is loaded: its config is read at import time.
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

  /** A funded 2-of-3 escrow and two refunds of its one outpoint, each signed by buyer and seller. */
  async function fundedEscrow() {
    const provider = require('../../src/modules/open-settlement/multisig.provider')
    const tradeId = `regtest-truth-${randomBytes(8).toString('hex')}`
    const buyer = ECPair.makeRandom({ network })
    const seller = ECPair.makeRandom({ network })
    const buyerPubkey = Buffer.from(buyer.publicKey).toString('hex')
    const sellerPubkey = Buffer.from(seller.publicKey).toString('hex')
    const { address: multisigAddr, arbiterPubkeyHex } = await provider.multisigProvider.getDepositAddress(tradeId, buyerPubkey, sellerPubkey)
    const funding = await wallet.pay(multisigAddr, 100_000)
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${multisigAddr}/utxo`)) as { txid: string }[]).some((u) => u.txid === funding) ? true : undefined)
    await mine(1)
    const locked = await provider.multisigProvider.lockFunds({ tradeId, lockedAmount: '0.00100000', buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, multisigAddr })
    const escrow = {
      tradeId, buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, buyerId: 'buyer-id', sellerId: 'seller-id',
      lockedAmount: '0.00100000', fundedAmount: '0.00100000', txLockId: locked.txId, txLockVout: locked.vout, multisigAddr, status: 'LOCKED',
    }
    const { combineAndFinalizeEscrowPsbt } = require('../../packages/sails-sdk/src/modules/wallet-verification')
    const signedRefund = async (destination: string) => {
      const { psbtBase64 } = await provider.multisigProvider.buildUnsignedRefund(escrow, destination)
      const signed = [buyer, seller].map((key) => {
        const psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network })
        psbt.signInput(0, key)
        return psbt.toBase64()
      })
      const { txId, rawTxHex } = combineAndFinalizeEscrowPsbt(psbtBase64, signed, 'regtest')
      return { psbtBase64, signed, txId: txId as string, rawTxHex: rawTxHex as string }
    }
    // Both built while the outpoint is unspent: the same money, two different destinations.
    const ours = await signedRefund(address(seller))
    const conflict = await signedRefund(address(buyer))
    const outspend = async () => JSON.parse(await esplora(`/tx/${locked.txId}/outspend/${locked.vout}`)) as { spent: boolean; txid?: string }
    const spentBy = (txid: string) => waitFor(`the outpoint spent by ${txid}`, async () => ((await outspend()).txid === txid ? true : undefined))
    return { provider, escrow, ours, conflict, spentBy, outspend }
  }

  it("a rejected broadcast does not become sent", async () => {
    const { provider, escrow, ours, conflict, spentBy } = await fundedEscrow()
    await esplora('/tx', { method: 'POST', body: conflict.rawTxHex })
    await spentBy(conflict.txId)

    await expect(provider.multisigProvider.finalizeRefund(escrow, ours.psbtBase64, ours.signed)).rejects.toThrow(/rejected with 400/)
    // The trap this closes: /status answers a txid the source never had; only /hex says it does not have it.
    expect(JSON.parse(await esplora(`/tx/${ours.txId}/status`))).toEqual({ confirmed: false })
    expect(await provider.fetchTransactionExistence(ours.txId)).toEqual({ exists: false, confirmed: false })
    console.log('REGTEST BROADCAST REJECTED NOT SENT: PASS')
  })

  it("recovery rebroadcasts the same transaction, without a new spend", async () => {
    const { provider, escrow, ours, spentBy } = await fundedEscrow()

    const first = await provider.multisigProvider.reconcilePendingSettlement(escrow, ours.psbtBase64, ours.signed)
    expect(first).toMatchObject({ outcome: 'NEWLY_BROADCAST', txId: ours.txId })
    await spentBy(ours.txId)
    const again = await provider.multisigProvider.reconcilePendingSettlement(escrow, ours.psbtBase64, ours.signed)
    expect(again).toMatchObject({ outcome: 'ALREADY_BROADCAST', txId: ours.txId })
    console.log('REGTEST BROADCAST RECOVERY SAME TX: PASS')
  })

  it("a transaction a reorg removed leaves pending and goes back to reconciliation", async () => {
    const { provider, escrow, ours, conflict, spentBy, outspend } = await fundedEscrow()
    await esplora('/tx', { method: 'POST', body: ours.rawTxHex })
    await spentBy(ours.txId)
    await mine(1)
    expect(await provider.fetchTransactionExistence(ours.txId)).toEqual({ exists: true, confirmed: true })

    // Reorg the block out and mine a longer chain that spends the same outpoint differently.
    cli('invalidateblock', cli('getbestblockhash'))
    const miner = cli('-rpcwallet=harness-miner', 'getnewaddress')
    cli('generateblock', miner, JSON.stringify([conflict.rawTxHex]))
    await mine(1)
    await synced()
    await waitFor('the removed transaction to be unknown', async () =>
      (await provider.fetchTransactionExistence(ours.txId)).exists ? undefined : true)

    expect(await outspend()).toMatchObject({ spent: true, txid: conflict.txId })
    // Reconciliation sees a spend it did not produce and fails closed: nothing is sent.
    expect(await provider.multisigProvider.reconcilePendingSettlement(escrow, ours.psbtBase64, ours.signed)).toMatchObject({ outcome: 'ANOMALY' })
    console.log('REGTEST BROADCAST REORG REMOVED: PASS')
  })
})
