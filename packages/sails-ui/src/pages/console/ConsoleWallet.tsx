/**
 * Console wallet link (J1, Draft, development only: the WDK stays out of the production build, CTO 2026-12-06).
 * Sign in with a passkey (or create the account from an invitation), choose a role, make or restore the BTC wallet on this
 * device, and link its address by signing the server's one-time challenge. The seed never leaves this page; the server
 * receives the public address, the message and the signature only.
 */
import { useCallback, useEffect, useState } from 'react'
import { PageHeader } from '../../components/layout/PageHeader'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { ConsoleApiError, consoleErrorText, type Me, type WalletBinding, type WalletOption } from '../../lib/console/consoleApi'
import { clearSession, consoleApi, replaceToken, startSession, useConsoleSession } from '../../lib/console/consoleSession'
import { createPasskey, passkeySupported, getPasskey } from '../../lib/console/passkey'
import { decryptBackup, encryptBackup } from '../../lib/wallet/backup'
import { addressOf, createSeed, isValidSeed, proveControl, type BtcNetwork } from '../../lib/wallet/btcWallet'
import { EsploraClient } from '../../lib/wallet/esploraClient'

const ESPLORA = import.meta.env.VITE_REGTEST_ESPLORA_URL ?? 'http://127.0.0.1:8094/regtest/api'
const ROLE_NAME: Record<string, string> = { WALLET_INTEGRATOR: 'Integrador de carteira', ARBITER: 'Árbitro', NODE_OPERATOR: 'Operador do nó', TREASURY_VIEW: 'Tesouraria (leitura)', ADMIN: 'Administrador' }
const when = (iso: string) => new Date(iso).toLocaleString('pt-BR')
const MIN_PASS = 12

export function ConsoleWallet() {
  const { token, active } = useConsoleSession()
  const [status, setStatus] = useState('')
  const guard = useCallback(async (fn: () => Promise<void>) => {
    setStatus('')
    try { await fn() } catch (e) {
      if (e instanceof ConsoleApiError && e.status === 401 && e.code === 'AUTH_ERROR') clearSession()
      setStatus(e instanceof ConsoleApiError ? consoleErrorText(e) : e instanceof Error && e.name === 'NotAllowedError' ? 'A passkey foi cancelada.' : consoleErrorText(e))
    }
  }, [])

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-6">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        Ensaio em desenvolvimento, rede de teste (regtest). A semente fica neste navegador e nunca vai ao nó.
      </div>
      <PageHeader title="Carteira da Console" meta={active ? ROLE_NAME[active.role] ?? active.role : 'Entrar'} />
      {token && active ? <Signed guard={guard} onSignOut={() => guard(async () => { await consoleApi.logout().catch(() => null); clearSession() })} /> : <SignIn guard={guard} />}
      <p role="status" className="mt-3 text-body-sm text-brand-danger-fg" data-testid="console-status">{status}</p>
    </main>
  )
}

type Guard = (fn: () => Promise<void>) => Promise<void>

function SignIn({ guard }: { guard: Guard }) {
  const [invite, setInvite] = useState('')
  const [name, setName] = useState('')
  const ok = passkeySupported()
  if (!ok) return <Card className="mt-4 p-4 text-body-sm">Este navegador não oferece passkey. Use uma versão recente do Chrome, Edge, Safari ou Firefox.</Card>
  return (
    <Card className="mt-4 grid gap-4 p-4">
      <div className="grid gap-2">
        <h2 className="text-body font-semibold">Entrar</h2>
        <Button onClick={() => guard(async () => {
          const { challengeId, options } = await consoleApi.loginOptions()
          const response = await getPasskey(options)
          const s = await consoleApi.loginVerify(challengeId, response)
          startSession(s, s.active)
        })}>Entrar com passkey</Button>
      </div>
      <div className="grid gap-2 border-t border-brand-border pt-4">
        <h2 className="text-body font-semibold">Primeiro acesso, com convite</h2>
        <label className="text-body-sm">Código do convite<Input value={invite} onChange={(e) => setInvite(e.target.value.trim())} autoComplete="off" spellCheck={false} /></label>
        <label className="text-body-sm">Seu nome na Console<Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
        <Button variant="outline" disabled={!/^[0-9a-f]{64}$/.test(invite) || !name.trim()} onClick={() => guard(async () => {
          const { challengeId, options } = await consoleApi.registerOptions(invite, name.trim())
          const response = await createPasskey(options)
          const s = await consoleApi.registerVerify(invite, challengeId, response)
          setInvite('')
          startSession(s, s.active)
        })}>Criar passkey e entrar</Button>
      </div>
    </Card>
  )
}

function Signed({ guard, onSignOut }: { guard: Guard; onSignOut: () => void }) {
  const { active } = useConsoleSession()
  const [me, setMe] = useState<Me | null>(null)
  useEffect(() => { void guard(async () => setMe(await consoleApi.me())) }, [guard, active?.grantId])
  const canLink = active && ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR'].includes(active.role)
  const others = (me?.grants ?? []).filter((g) => g.id !== active?.grantId && !['TREASURY_VIEW', 'ADMIN'].includes(g.role))
  return (
    <>
      <Card className="mt-4 flex flex-wrap items-center gap-2 p-4">
        <span className="text-body-sm">Papel ativo: <strong>{active ? ROLE_NAME[active.role] ?? active.role : ''}</strong></span>
        {others.map((g) => (
          <Button key={g.id} size="sm" variant="outline" onClick={() => guard(async () => { const s = await consoleApi.switchRole(g.id); replaceToken(s, { grantId: g.id, role: g.role, scopeId: g.scopeId }) })}>
            Usar como {ROLE_NAME[g.role] ?? g.role}
          </Button>
        ))}
        <Button size="sm" variant="outline" className="ml-auto" onClick={onSignOut}>Sair</Button>
      </Card>
      {canLink ? <LinkWallet guard={guard} /> : <Card className="mt-4 p-4 text-body-sm">Este papel não recebe repasse, então não tem carteira para vincular.</Card>}
    </>
  )
}

function LinkWallet({ guard }: { guard: Guard }) {
  const [options, setOptions] = useState<WalletOption[] | null>(null)
  const [bindings, setBindings] = useState<WalletBinding[]>([])
  const [seed, setSeed] = useState('')
  const [address, setAddress] = useState('')
  const [pass, setPass] = useState('')
  const [blob, setBlob] = useState('')
  const [backedUp, setBackedUp] = useState(false)
  const [note, setNote] = useState('')
  const [reauth, setReauth] = useState(false)
  const { active } = useConsoleSession()
  const option = options?.[0]
  const network = option?.network as BtcNetwork | undefined
  const client = new EsploraClient(ESPLORA)
  const refresh = useCallback(() => guard(async () => { const [o, b] = await Promise.all([consoleApi.walletOptions(), consoleApi.walletBindings()]); setOptions(o); setBindings(b) }), [guard])
  useEffect(() => { void refresh() }, [refresh])

  const current = bindings.find((b) => b.status === 'ACTIVE')
  const supported = option && option.asset === 'BTC' && network === 'regtest'
  const show = async (s: string) => { setSeed(s); setAddress(await addressOf(s, 'regtest', client)) }

  if (options && !supported) return <Card className="mt-4 p-4 text-body-sm">Indisponível: este nó não aceita vínculo de carteira Bitcoin em regtest.</Card>
  return (
    <>
      <Card className="mt-4 grid gap-2 p-4">
        <h2 className="text-body font-semibold">Vínculo ativo</h2>
        {current ? (
          <p className="text-body-sm" data-testid="active-binding"><Badge>{current.asset} · {current.network}</Badge> <span className="break-all font-mono">{current.address}</span> <span className="text-brand-text-secondary">provado em {when(current.provedAt)}</span></p>
        ) : <p className="text-body-sm text-brand-text-secondary" data-testid="active-binding">Nenhum vínculo. Sem vínculo, o valor fica retido e registrado.</p>}
        {bindings.filter((b) => b.status === 'REPLACED').map((b) => (
          <p key={b.id} className="text-body-sm text-brand-text-secondary">Substituído: <span className="break-all font-mono">{b.address}</span> (até {b.replacedAt ? when(b.replacedAt) : ''})</p>
        ))}
      </Card>

      <Card className="mt-4 grid gap-3 p-4">
        <h2 className="text-body font-semibold">Carteira neste dispositivo</h2>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!supported} onClick={() => guard(async () => { await show(await createSeed()); setBackedUp(false); setBlob(''); setNote('Carteira criada. Gere o backup antes de vincular.') })}>Criar carteira</Button>
        </div>
        <label className="text-body-sm">Senha do backup (mínimo {MIN_PASS} caracteres)<Input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" /></label>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={!seed || pass.length < MIN_PASS} onClick={() => guard(async () => { setBlob(await encryptBackup(seed, pass)); setBackedUp(true); setNote('Backup cifrado gerado. Guarde o texto e a senha fora deste navegador.') })}>Gerar backup cifrado</Button>
          <Button variant="outline" disabled={!blob || pass.length < MIN_PASS} onClick={() => guard(async () => { const s = await decryptBackup(blob, pass); if (!(await isValidSeed(s))) throw new Error('invalid seed'); await show(s); setBackedUp(true); setNote('Carteira restaurada do backup.') })}>Restaurar do backup</Button>
        </div>
        <label className="text-body-sm">Backup cifrado<textarea className="mt-1 w-full rounded-md border border-brand-border p-2 font-mono text-body-sm" rows={3} value={blob} onChange={(e) => setBlob(e.target.value)} /></label>
        {address && <p className="text-body-sm">Endereço de recebimento: <span className="break-all font-mono" data-testid="wallet-address">{address}</span></p>}
        <Button disabled={!seed || !backedUp || !supported || address === current?.address} onClick={() => guard(async () => {
          if (!option || !network) return
          setReauth(false)
          try {
            const c = await consoleApi.walletChallenge(option.asset, option.network, address)
            const { signature } = await proveControl(seed, network, client, c.message)
            await consoleApi.walletBind(c.challengeId, address, signature)
          } catch (e) {
            if (e instanceof ConsoleApiError && e.code === 'REAUTH_REQUIRED') setReauth(true)
            throw e
          }
          setNote(current ? 'Endereço trocado. O anterior fica no histórico.' : 'Endereço vinculado.')
          await refresh()
        })}>{current ? 'Trocar endereço' : 'Vincular endereço'}</Button>
        {reauth && (
          <Button variant="outline" onClick={() => guard(async () => {
            // A fresh passkey keeps this page (and the wallet in memory); the same role is chosen again.
            const { challengeId, options: o } = await consoleApi.loginOptions()
            const s = await consoleApi.loginVerify(challengeId, await getPasskey(o), active?.grantId)
            startSession(s, s.active)
            setReauth(false)
            setNote('Passkey confirmada. Toque em vincular de novo.')
          })}>Confirmar com passkey</Button>
        )}
        <p className="text-body-sm text-brand-text-secondary" data-testid="wallet-note">{note}</p>
      </Card>
    </>
  )
}
