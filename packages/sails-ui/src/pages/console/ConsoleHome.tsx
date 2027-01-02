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
import { addressView, type AddressRead } from '../../lib/console/addressView'
import { formatDateTime } from '../../lib/format'
import { t, type MessageKey } from '../../i18n'

const roleName = (role: ConsoleRole) => t(`console.role.${role}` as MessageKey)
/** The node enforces both lists; the page only avoids offering what it will refuse. */
const LINKING: ConsoleRole[] = ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR']
const NEEDS_NEW_LOGIN: ConsoleRole[] = ['TREASURY_VIEW', 'ADMIN']
const when = (iso: string) => formatDateTime(iso)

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
      setStatus(e instanceof Error && (e.name === 'NotAllowedError' || e.message === 'passkey cancelled') ? t('console.cancelled') : consoleErrorText(e))
    }
  }, [])

  return (
    <div className="mx-auto w-full max-w-3xl">
      <div role="note" className="mb-4 rounded-lg border border-brand-warning/25 bg-brand-warning/10 px-4 py-3 text-body-sm text-brand-warning-fg">
        {t('console.devNote')}
      </div>
      <PageHeader title={t('console.title')} meta={active ? roleName(active.role) : t('console.signInMeta')} />
      {token && active ? <Signed guard={guard} onSignOut={() => guard(async () => { await consoleApi.logout().catch(() => null); clearSession() })} /> : <SignIn guard={guard} />}
      <p role="status" className="mt-3 text-body-sm text-brand-danger-fg" data-testid="console-status">{status}</p>
    </div>
  )
}

function SignIn({ guard }: { guard: Guard }) {
  const [invite, setInvite] = useState('')
  const [name, setName] = useState('')
  if (!passkeySupported()) return <Card className="mt-4 p-4 text-body-sm">{t('console.noPasskey')}</Card>
  return (
    <Card className="mt-4 grid gap-4 p-4">
      <div className="grid gap-2">
        <h2 className="text-body font-semibold">{t('console.signInHeading')}</h2>
        <Button onClick={() => guard(() => signIn())}>{t('console.signInButton')}</Button>
      </div>
      <div className="grid gap-2 border-t border-brand-border pt-4">
        <h2 className="text-body font-semibold">{t('console.inviteHeading')}</h2>
        <label className="text-body-sm">{t('console.inviteCode')}<Input value={invite} onChange={(e) => setInvite(e.target.value.trim())} autoComplete="off" spellCheck={false} /></label>
        <label className="text-body-sm">{t('console.inviteName')}<Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
        <Button variant="outline" disabled={!/^[0-9a-f]{64}$/.test(invite) || !name.trim()} onClick={() => guard(async () => {
          const { challengeId, options } = await consoleApi.registerOptions(invite, name.trim())
          const s = await consoleApi.registerVerify(invite, challengeId, await createPasskey(options))
          setInvite('')
          startSession(s, s.active)
        })}>{t('console.inviteSubmit')}</Button>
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
        <span className="text-body-sm">{t('console.activeRole')} <strong>{roleName(active.role)}</strong></span>
        {others.map((g) => (
          <Button key={g.id} size="sm" variant="outline" onClick={() => guard(async () => {
            if (NEEDS_NEW_LOGIN.includes(g.role)) return signIn(g.id)
            const s = await consoleApi.switchRole(g.id)
            replaceToken(s, { grantId: g.id, role: g.role, scopeId: g.scopeId })
          })}>
            {t('console.useAs', { role: roleName(g.role) })}
          </Button>
        ))}
        <Button size="sm" variant="outline" className="ml-auto" onClick={onSignOut}>{t('console.signOut')}</Button>
      </Card>
      {LINKING.includes(active.role)
        ? <ReceivingAddress key={active.grantId} guard={guard} />
        : <Card className="mt-4 p-4 text-body-sm">{t('console.noReceiving')}</Card>}
    </>
  )
}

/** Optional: nothing else in the Console depends on it. */
function ReceivingAddress({ guard }: { guard: Guard }) {
  const { active } = useConsoleSession()
  const [options, setOptions] = useState<WalletOption[] | null>(null)
  const [bindings, setBindings] = useState<WalletBinding[]>([])
  const [read, setRead] = useState<AddressRead>('loading')
  const [address, setAddress] = useState('')
  const [challenge, setChallenge] = useState<WalletChallenge | null>(null)
  const [signature, setSignature] = useState('')
  const [note, setNote] = useState('')
  const [reauth, setReauth] = useState(false)
  // The card says "none" only after a read that finished; a failed read (also after a bind) is reported as such.
  const refresh = useCallback(() => guard(async () => {
    try {
      const [o, b] = await Promise.all([consoleApi.walletOptions(), consoleApi.walletBindings()])
      setOptions(o); setBindings(b); setRead('ready')
    } catch (e) { setRead('failed'); throw e }
  }), [guard])
  useEffect(() => { void refresh() }, [refresh])

  const option = options?.[0]
  const current = bindings.find((b) => b.status === 'ACTIVE')
  const view = addressView(read, !!current)
  if (options && !(option?.asset === 'BTC' && option.network === 'regtest')) return <Card className="mt-4 p-4 text-body-sm">{t('console.addr.unavailable')}</Card>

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
    setNote(current ? t('console.addr.swapped') : t('console.addr.bound'))
    setAddress('')
    await refresh()
  })

  return (
    <>
      <Card className="mt-4 grid gap-2 p-4">
        <h2 className="text-body font-semibold">{t('console.addr.heading')}</h2>
        {view === 'active' && current ? (
          <div className="text-body-sm" data-testid="active-binding"><Badge>{current.asset} · {current.network}</Badge> <span className="break-all font-mono">{current.address}</span> <span className="text-brand-text-secondary">{t('console.addr.provedAt', { when: when(current.provedAt) })}</span></div>
        ) : (
          <p className="text-body-sm text-brand-text-secondary" data-testid="active-binding">{t(view === 'loading' ? 'console.addr.loading' : view === 'failed' ? 'console.addr.failed' : 'console.addr.none')}</p>
        )}
        {bindings.filter((b) => b.status === 'REPLACED').map((b) => (
          <p key={b.id} className="text-body-sm text-brand-text-secondary">{t('console.addr.replaced')} <span className="break-all font-mono">{b.address}</span> {b.replacedAt ? t('console.addr.until', { when: when(b.replacedAt) }) : null}</p>
        ))}
      </Card>

      <Card className="mt-4 grid gap-3 p-4">
        <h2 className="text-body font-semibold">{current ? t('console.addr.change') : t('console.addr.bind')}</h2>
        <label className="text-body-sm">{t('console.addr.field', { type: option?.addressType ?? '' })}<Input value={address} onChange={(e) => { setAddress(e.target.value.trim()); setChallenge(null) }} autoComplete="off" spellCheck={false} /></label>
        <Button disabled={!option || !address || address === current?.address} onClick={start}>{t('console.addr.ask')}</Button>
        {challenge && (
          <>
            <p className="text-body-sm">{t('console.addr.signHelp', { when: when(challenge.expiresAt) })}</p>
            <pre className="whitespace-pre-wrap break-all rounded-md bg-brand-elevated p-3 font-mono text-body-sm" data-testid="wallet-message">{challenge.message}</pre>
            <CopyButton value={challenge.message} label={t('console.addr.copy')} />
            <label className="text-body-sm">{t('console.addr.signature')}<Input value={signature} onChange={(e) => setSignature(e.target.value)} autoComplete="off" spellCheck={false} /></label>
            <Button disabled={!signature.trim()} onClick={finish}>{t('console.addr.confirm')}</Button>
          </>
        )}
        {reauth && (
          <Button variant="outline" onClick={() => guard(async () => {
            await signIn(active?.grantId)
            setReauth(false)
            setNote(t('console.addr.passkeyDone'))
          })}>{t('console.addr.passkeyConfirm')}</Button>
        )}
        <p role="status" className="text-body-sm text-brand-text-secondary" data-testid="wallet-note">{note}</p>
      </Card>
    </>
  )
}
