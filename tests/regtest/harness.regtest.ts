// T-1 smoke: a real regtest node and Esplora, a deposit sent by a wallet outside the product, and the real
// MultisigProvider reading it through MULTISIG_EXPLORER_API_URL. Not part of the default lanes (the suffix is outside
// jest.config.js testMatch); run by .github/workflows/regtest-harness.yml.
// HARNESS_MUTANT=no-mine leaves the deposit unconfirmed: the run must then fail.
import { randomBytes } from 'crypto'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { createExternalWallet } from './externalWallet'
import { esplora, mine, startChain, startExplorer, waitFor, seedFeeEstimates, SHIM_FEE_SATS_PER_VBYTE } from './stack'

const ECPair = ECPairFactory(ecc)
const clientKey = () => Buffer.from(ECPair.makeRandom().publicKey).toString('hex')

describe('BTC regtest harness', () => {
  jest.setTimeout(600_000)
  let explorer: Awaited<ReturnType<typeof startExplorer>>

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    // Set before the product is loaded: its config is read at import time.
    process.env.MULTISIG_EXPLORER_API_URL = explorer.url
    process.env.MULTISIG_NETWORK = 'regtest'
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = randomBytes(32).toString('hex')
    process.env.TRUSTED_ARBITRATORS = 'regtest-harness-arbiter'
  })
  afterAll(async () => {
    await explorer?.close()
    await require('../../src/common/database').prisma.$disconnect()
  })

  it('reads an exact external deposit through the real provider', async () => {
    const { multisigProvider } = require('../../src/modules/open-settlement/multisig.provider')
    const tradeId = `regtest-harness-${randomBytes(8).toString('hex')}`
    const buyerPubkey = clientKey()
    const sellerPubkey = clientKey()
    const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress(tradeId, buyerPubkey, sellerPubkey)
    expect(address.startsWith('bcrt1')).toBe(true)

    const wallet = createExternalWallet()
    await wallet.fund('0.01')
    const txid = await wallet.pay(address, 100_000)
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${address}/utxo`)) as { txid: string }[]).some((u) => u.txid === txid) ? true : undefined)
    if (process.env.HARNESS_MUTANT !== 'no-mine') await mine(1)

    const locked = await multisigProvider.lockFunds({ tradeId, lockedAmount: '0.001', buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, multisigAddr: address })
    expect(locked).toMatchObject({ txId: txid, address, fundedAmount: 100_000 })
    const onChain = JSON.parse(await esplora(`/tx/${txid}`)) as { vout: { scriptpubkey_address: string; value: number }[] }
    expect(onChain.vout[locked.vout]).toMatchObject({ scriptpubkey_address: address, value: 100_000 })

    if (process.env.HARNESS_FEE_SHIM === 'off') {
      expect(await seedFeeEstimates()).toBeGreaterThan(0)
    } else {
      const fees = await (await fetch(`${explorer.url}/fee-estimates`)).json()
      expect(fees).toMatchObject({ '3': SHIM_FEE_SATS_PER_VBYTE })
    }
    console.log(`[harness] address=${address} outpoint=${txid}:${locked.vout} sats=${locked.fundedAmount}`)
    console.log('REGTEST HARNESS: PASS')
  })
})
