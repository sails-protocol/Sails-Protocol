/**
 * Console entry (#885, Draft, development only): sign in with a passkey (or create the account from an invitation) and
 * use the roles the node granted. No wallet is needed to get in. A receiving role may link a Bitcoin address by signing
 * the node's one-time message in its own wallet and pasting the signature: this page holds no seed and no wallet key.
 */
import { useCallback, useEffect, useState } from 'react'
import { PageHeader } from '../../components/layout/PageHeader'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { CopyButton } from '../../components/ui/CopyButton'
import { Input } from '../../components/ui/input'
import { ConsoleApiError, consoleErrorText, type ConsoleRole, type Me, type WalletBinding, type WalletChallenge, type WalletOption } from '../../lib/console/consoleApi'
import { clearSession, consoleApi, replaceToken, startSession, useConsoleSession } from '../../lib/console/consoleSession'
import { createPasskey, passkeySupported, getPasskey } from '../../lib/console/passkey'

const ROLE_NAME: Record<ConsoleRole, string> = { WALLET_INTEGRATOR: 'Integrador de carteira', ARBITER: 'Árbitro', NODE_OPERATOR: 'Operador do nó', TREASURY_VIEW: 'Tesouraria (leitura)', ADMIN: 'Administrador' }
/** The node enforces both lists; the page only avoids offering what it will refuse. */
const LINKING: ConsoleRole[] = ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR']
const NEEDS_NEW_LOGIN: ConsoleRole[] = ['TREASURY_VIEW', 'ADMIN']
const when = (iso: string) => new Date(iso).toLocaleString('pt-BR')

type Guard = (fn: () => Promise<void>) => Promise<void>

/** A fresh passkey assertion for the given role; the page keeps its place. */
async function signIn(grantId?: string) {
  const { challengeId, options } = await consoleApi.loginOptions()
  const s = await consoleApi.loginVerify(challengeId, await getPasskey(options), grantId)
  startSession(s, s.active)
}

export function ConsoleHome() {
  const { token, active } = useConsoleSession()
  const [status, setStatus] = useState('')
  const guard = useCallback<Guard>(async (fn) => {
    setStatus('')
    try { await fn() } catch (e) {
      if (e instanceof ConsoleApiError && e.status === 401 && e.code === 'AUTH_ERROR') clearSession()
      setStatus(e instanceof Error && e.name === 'NotAllowedError' ? 'A passkey foi cancelada.' : consoleErrorText(e))
    }
  }, [])

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-6">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        Ensaio em desenvolvimento, rede de teste (regtest).
      </div>
      <PageHeader title="Console" meta={active ? ROLE_NAME[active.role] : 'Entrar'} />
      {token && active ? <Signed guard={guard} onSignOut={() => guard(async () => { await consoleApi.logout().catch(() => null); clearSession() })} /> : <SignIn guard={guard} />}
      <p role="status" className="mt-3 text-body-sm text-brand-danger-fg" data-testid="console-status">{status}</p>
    </main>
  )
}

function SignIn({ guard }: { guard: Guard }) {
  const [invite, setInvite] = useState('')
  const [name, setName] = useState('')
  if (!passkeySupported()) return <Card className="mt-4 p-4 text-body-sm">Este navegador não oferece passkey. Use uma versão recente do Chrome, Edge, Safari ou Firefox.</Card>
  return (
    <Card className="mt-4 grid gap-4 p-4">
      <div className="grid gap-2">
        <h2 className="text-body font-semibold">Entrar</h2>
        <Button onClick={() => guard(() => signIn())}>Entrar com passkey</Button>
      </div>
      <div className="grid gap-2 border-t border-brand-border pt-4">
        <h2 className="text-body font-semibold">Primeiro acesso, com convite</h2>
        <label className="text-body-sm">Código do convite<Input value={invite} onChange={(e) => setInvite(e.target.value.trim())} autoComplete="off" spellCheck={false} /></label>
        <label className="text-body-sm">Seu nome na Console<Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
        <Button variant="outline" disabled={!/^[0-9a-f]{64}$/.test(invite) || !name.trim()} onClick={() => guard(async () => {
          const { challengeId, options } = await consoleApi.registerOptions(invite, name.trim())
          const s = await consoleApi.registerVerify(invite, challengeId, await createPasskey(options))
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
  if (!active) return null
  const others = (me?.grants ?? []).filter((g) => g.id !== active.grantId)
  return (
    <>
      <Card className="mt-4 flex flex-wrap items-center gap-2 p-4">
        <span className="text-body-sm">Papel ativo: <strong>{ROLE_NAME[active.role]}</strong></span>
        {others.map((g) => (
          <Button key={g.id} size="sm" variant="outline" onClick={() => guard(async () => {
            if (NEEDS_NEW_LOGIN.includes(g.role)) return signIn(g.id)
            const s = await consoleApi.switchRole(g.id)
            replaceToken(s, { grantId: g.id, role: g.role, scopeId: g.scopeId })
          })}>
            Usar como {ROLE_NAME[g.role]}
          </Button>
        ))}
        <Button size="sm" variant="outline" className="ml-auto" onClick={onSignOut}>Sair</Button>
      </Card>
      {LINKING.includes(active.role)
        ? <ReceivingAddress key={active.grantId} guard={guard} />
        : <Card className="mt-4 p-4 text-body-sm">Este papel não recebe repasse, então não tem endereço para vincular.</Card>}
    </>
  )
}

/** Optional: nothing else in the Console depends on it. */
function ReceivingAddress({ guard }: { guard: Guard }) {
  const { active } = useConsoleSession()
  const [options, setOptions] = useState<WalletOption[] | null>(null)
  const [bindings, setBindings] = useState<WalletBinding[]>([])
  const [address, setAddress] = useState('')
  const [challenge, setChallenge] = useState<WalletChallenge | null>(null)
  const [signature, setSignature] = useState('')
  const [note, setNote] = useState('')
  const [reauth, setReauth] = useState(false)
  const refresh = useCallback(() => guard(async () => { const [o, b] = await Promise.all([consoleApi.walletOptions(), consoleApi.walletBindings()]); setOptions(o); setBindings(b) }), [guard])
  useEffect(() => { void refresh() }, [refresh])

  const option = options?.[0]
  const current = bindings.find((b) => b.status === 'ACTIVE')
  if (options && !(option?.asset === 'BTC' && option.network === 'regtest')) return <Card className="mt-4 p-4 text-body-sm">Indisponível: este nó não aceita vínculo de endereço Bitcoin em regtest.</Card>

  const needsPasskey = (e: unknown) => { if (e instanceof ConsoleApiError && e.code === 'REAUTH_REQUIRED') setReauth(true) }
  const start = () => guard(async () => {
    if (!option) return
    setNote('')
    setReauth(false)
    setSignature('')
    try { setChallenge(await consoleApi.walletChallenge(option.asset, option.network, address)) } catch (e) { needsPasskey(e); throw e }
  })
  const finish = () => guard(async () => {
    if (!challenge) return
    // The node accepts each message once, so a refusal means asking for a new one.
    setChallenge(null)
    try { await consoleApi.walletBind(challenge.challengeId, address, signature.trim()) } catch (e) { needsPasskey(e); throw e }
    setNote(current ? 'Endereço trocado. O anterior fica no histórico.' : 'Endereço vinculado.')
    setAddress('')
    await refresh()
  })

  return (
    <>
      <Card className="mt-4 grid gap-2 p-4">
        <h2 className="text-body font-semibold">Endereço de recebimento</h2>
        {current ? (
          <div className="text-body-sm" data-testid="active-binding"><Badge>{current.asset} · {current.network}</Badge> <span className="break-all font-mono">{current.address}</span> <span className="text-brand-text-secondary">provado em {when(current.provedAt)}</span></div>
        ) : <p className="text-body-sm text-brand-text-secondary" data-testid="active-binding">Nenhum vínculo. Sem vínculo, o valor fica retido e registrado.</p>}
        {bindings.filter((b) => b.status === 'REPLACED').map((b) => (
          <p key={b.id} className="text-body-sm text-brand-text-secondary">Substituído: <span className="break-all font-mono">{b.address}</span> (até {b.replacedAt ? when(b.replacedAt) : ''})</p>
        ))}
      </Card>

      <Card className="mt-4 grid gap-3 p-4">
        <h2 className="text-body font-semibold">{current ? 'Trocar endereço' : 'Vincular endereço'}</h2>
        <label className="text-body-sm">Endereço da sua carteira ({option?.addressType})<Input value={address} onChange={(e) => { setAddress(e.target.value.trim()); setChallenge(null) }} autoComplete="off" spellCheck={false} /></label>
        <Button disabled={!option || !address || address === current?.address} onClick={start}>Pedir mensagem para assinar</Button>
        {challenge && (
          <>
            <p className="text-body-sm">Na sua carteira, use “Assinar mensagem” com esse endereço. Vale até {when(challenge.expiresAt)}. Nunca cole aqui chave privada nem frase de recuperação.</p>
            <pre className="whitespace-pre-wrap break-all rounded-md bg-brand-elevated p-3 font-mono text-body-sm" data-testid="wallet-message">{challenge.message}</pre>
            <CopyButton value={challenge.message} label="Copiar mensagem" />
            <label className="text-body-sm">Assinatura<Input value={signature} onChange={(e) => setSignature(e.target.value)} autoComplete="off" spellCheck={false} /></label>
            <Button disabled={!signature.trim()} onClick={finish}>Confirmar vínculo</Button>
          </>
        )}
        {reauth && (
          <Button variant="outline" onClick={() => guard(async () => {
            await signIn(active?.grantId)
            setReauth(false)
            setNote('Passkey confirmada. Peça a mensagem de novo.')
          })}>Confirmar com passkey</Button>
        )}
        <p role="status" className="text-body-sm text-brand-text-secondary" data-testid="wallet-note">{note}</p>
      </Card>
    </>
  )
}
