// The depositor's wallet, outside the product: one throwaway P2WPKH key, change back to the same address, so every
// input of a deposit comes from one script. Regtest only; the key lives in memory and is never printed.
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { esplora, mine, sendFromMiner, waitFor } from './stack'

const network = bitcoin.networks.regtest
const FEE_SATS = 500n
const DUST_SATS = 294n

type Utxo = { txid: string; vout: number; value: number; status: { confirmed: boolean } }

export function createExternalWallet() {
  const key = ECPairFactory(ecc).makeRandom({ network })
  const { address, output } = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network })
  const confirmed = async (): Promise<Utxo[]> =>
    (JSON.parse(await esplora(`/address/${address}/utxo`)) as Utxo[]).filter((u) => u.status.confirmed)

  return {
    address: address!,
    async fund(btc: string): Promise<void> {
      sendFromMiner(address!, btc)
      await mine(1)
      await waitFor('the wallet to see its funds', async () => ((await confirmed()).length ? true : undefined))
    },
    /** Pays exactly `sats` to `to` and broadcasts it. Returns the txid; mines nothing. */
    async pay(to: string, sats: number): Promise<string> {
      const utxos = await confirmed()
      const total = utxos.reduce((sum, u) => sum + BigInt(u.value), 0n)
      const change = total - BigInt(sats) - FEE_SATS
      if (change < 0n) throw new Error(`external wallet: ${total} sats cannot pay ${sats} plus the fee`)
      const psbt = new bitcoin.Psbt({ network })
      for (const u of utxos) psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: output!, value: BigInt(u.value) } })
      psbt.addOutput({ address: to, value: BigInt(sats) })
      if (change >= DUST_SATS) psbt.addOutput({ address: address!, value: change })
      psbt.signAllInputs(key)
      psbt.finalizeAllInputs()
      return (await esplora('/tx', { method: 'POST', body: psbt.extractTransaction().toHex() })).trim()
    },
  }
}
