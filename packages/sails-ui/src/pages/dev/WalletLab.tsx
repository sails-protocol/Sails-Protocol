/**
 * Dev-only (see App.tsx): the WDK BTC wallet trial inside the real UI bundle. Regtest, test seed, local Esplora.
 * The seed stays in this component's state; backup is encrypted in the browser. No Sails server is called.
 */
import { useState } from 'react'
import { PageHeader } from '../../components/layout/PageHeader'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { decryptBackup, encryptBackup } from '../../lib/wallet/backup'
import { addressOf, balanceOf, createSeed, isValidSeed, proveControl } from '../../lib/wallet/btcWallet'
import { EsploraClient, receivedTx } from '../../lib/wallet/esploraClient'

const ESPLORA = import.meta.env.VITE_REGTEST_ESPLORA_URL ?? 'http://127.0.0.1:8094/regtest/api'

export function WalletLab() {
  const [seed, setSeed] = useState('')
  const [pass, setPass] = useState('teste-descartavel')
  const [blob, setBlob] = useState('')
  const [address, setAddress] = useState('')
  const [proof, setProof] = useState('')
  const [chain, setChain] = useState('')
  const [status, setStatus] = useState('pronto')
  const client = new EsploraClient(ESPLORA)

  const run = (fn: () => Promise<void>) => fn().catch((e: unknown) => setStatus(`erro: ${e instanceof Error ? e.message : String(e)}`))
  const show = async (s: string) => setAddress(await addressOf(s, 'regtest', client))

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-6">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        Ensaio de desenvolvimento: carteira de teste em regtest. A semente não sai deste navegador.
      </div>
      <PageHeader title="Carteira BTC (ensaio)" meta="WDK no navegador" />
      <Card className="mt-4 grid gap-3 p-4">
        <label className="text-body-sm">Senha do backup (teste)<Input value={pass} onChange={(e) => setPass(e.target.value)} /></label>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => run(async () => { const s = await createSeed(); setSeed(s); await show(s); setStatus('carteira criada') })}>Criar</Button>
          <Button variant="outline" disabled={!seed} onClick={() => run(async () => { setBlob(await encryptBackup(seed, pass)); setStatus('backup cifrado gerado') })}>Backup cifrado</Button>
          <Button variant="outline" onClick={() => run(async () => { const s = await decryptBackup(blob, pass); if (!(await isValidSeed(s))) throw new Error('semente inválida'); setSeed(s); await show(s); setStatus('carteira restaurada') })}>Restaurar do backup</Button>
          <Button variant="outline" disabled={!seed} onClick={() => run(async () => { const r = await proveControl(seed, 'regtest', client, `sails-prova-de-controle:${crypto.randomUUID()}`); setProof(`assinatura verifica: ${r.verified}`) })}>Provar controle</Button>
          <Button variant="outline" disabled={!seed} onClick={() => run(async () => { const [b, t] = await Promise.all([balanceOf(seed, 'regtest', client), receivedTx(client, address)]); setChain(`saldo ${b} sats | ${t.length ? t.map((x) => `${x.txid} (${x.confirmations} conf.)`).join(', ') : 'sem transação'}`) })}>Ler a cadeia</Button>
        </div>
        <label className="text-body-sm">Backup cifrado<textarea className="mt-1 w-full rounded-md border border-brand-border p-2 font-mono text-body-sm" rows={3} value={blob} onChange={(e) => setBlob(e.target.value)} /></label>
        <dl className="grid gap-1 text-body-sm">
          <div><dt className="inline text-brand-text-secondary">Endereço: </dt><dd className="inline break-all font-mono" data-testid="addr">{address}</dd></div>
          <div><dt className="inline text-brand-text-secondary">Controle: </dt><dd className="inline" data-testid="proof">{proof}</dd></div>
          <div><dt className="inline text-brand-text-secondary">Cadeia ({ESPLORA}): </dt><dd className="inline break-all" data-testid="chain">{chain}</dd></div>
        </dl>
        <p role="status" className="text-body-sm" data-testid="status">{status}</p>
      </Card>
    </main>
  )
}
