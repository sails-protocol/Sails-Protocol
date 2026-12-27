import { useState, type ComponentProps } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { toast } from '../components/ui/toast'
import { useAuth, hasStoredIdentity, WrongPassphraseError } from '../context/AuthContext'
import { passwordStrength, tooShort } from '../lib/passwordStrength'
import { InfoTooltip } from '../components/ui/InfoTooltip'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { SafetyNote } from '../components/ui/SafetyNote'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../components/ui/dialog'
import { Card } from '../components/ui/card'
import { ArrowLeft, Eye, EyeOff, Link2, ListOrdered, ShieldCheck, Wallet } from 'lucide-react'
import { SettingsRow } from '../components/settings/SettingsRow'
import { ActivationFlow, RecoveryFlow } from '../components/settings/PortableIdentityDemo'
import { isDemoMode } from '../lib/demoMarkers'
import { t } from '../i18n'
import { errorMessage } from '../lib/errors'
import { cn } from '../lib/utils'

// Routes a visitor can see without a session. Cancelling the dialog returns
// there; returning to a protected route would bounce straight back here.
const isPublicPath = (path: string) => path === '/' || path.startsWith('/offer/')

// Demo: offer the activation sheet once per page load, on the first sign-in with a new key.
let activationOffered = false

/**
 * "Entrar" dialog, rendered at /login over the Market (App.tsx). One screen:
 * the passphrase of the local browser key, the only real method today, comes
 * first; the methods that do not exist yet are listed under it, disabled and
 * labelled "Em breve", never simulated.
 * Every existing `navigate('/login', { state: { from, amount } })` caller
 * keeps working: success returns to `from` carrying `amount`.
 */
export function Login() {
  const navigate = useNavigate()
  const location = useLocation()
  const state = location.state as { from?: string; amount?: number } | null
  // 'recover' and 'activate' are the CTO 29 portable identity flows, demo only (components/settings/PortableIdentityDemo.tsx).
  const [step, setStep] = useState<'entry' | 'recover' | 'activate'>('entry')
  const demo = isDemoMode()
  const { signInDemo } = useAuth()
  const finish = () => navigate(state?.from ?? '/', { replace: true, state: state?.amount ? { amount: state.amount } : undefined })

  const close = () => {
    const from = state?.from
    navigate(from && isPublicPath(from) ? from : '/', { replace: true })
  }

  return (
    <Dialog open onOpenChange={(open: boolean) => !open && close()}>
      {/* Below md a full-height sheet (content from the top); a centered dialog from md that scrolls when taller than the window (recovery result). */}
      <DialogContent className="max-w-sm grid-cols-1 md:max-h-[calc(100dvh-2rem)] md:overflow-y-auto max-md:inset-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:content-start max-md:overflow-y-auto max-md:border-0">
        {step === 'entry' ? (
          <>
            <LocalKeyStep
              entry
              title={t('auth.login.title')}
              notice={state?.from && state.from !== '/' ? t('auth.login.continue') : undefined}
              // Demo, first sign-in with a new key: "Ativar o Sails P2P" before returning.
              onConnected={(isNew) => {
                if (demo && isNew && !activationOffered) { activationOffered = true; setStep('activate') } else finish()
              }}
            />
            <section aria-labelledby="other-ways-title" className="mt-4">
              <h3 id="other-ways-title" className="text-heading text-brand-text">{t('auth.login.otherTitle')}</h3>
              {/* The demo can open the recovery flow, so "not available yet" would be wrong there. */}
              {!demo && <p className="mt-1 text-body-sm text-brand-text-secondary">{t('auth.login.otherDescription')}</p>}
              <Card className="mt-3 overflow-hidden border-brand-border-subtle bg-brand-surface">
                <ul className="divide-y divide-brand-border-subtle">
                  <SettingsRow
                    icon={ListOrdered}
                    label={t('identity.login.recoverOption')}
                    description={t('identity.login.recoverSubtitle')}
                    {...(demo ? { onClick: () => setStep('recover') } : { plannedLabel: t('common.soon') })}
                  />
                  <SettingsRow icon={Wallet} label="Satsails Wallet" plannedLabel={t('common.soon')} />
                  <SettingsRow icon={Link2} label="WalletConnect" plannedLabel={t('common.soon')} />
                </ul>
              </Card>
            </section>
          </>
        ) : step === 'recover' ? (
          // Demo: the recovered identity signs in as is (no new key, no activation sheet: the portable identity is already there).
          <RecoveryFlow
            onExit={() => setStep('entry')}
            onDone={() => signInDemo().then(() => { toast.success(t('auth.local.connected')); finish() }, () => toast.error(t('auth.local.connectFailed')))}
            doneLabel={t('identity.result.signIn')}
          />
        ) : (
          <ActivationFlow onDone={finish} />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Passphrase field with its own show/hide button; always starts hidden. */
function PassphraseInput({ className, ...props }: ComponentProps<typeof Input>) {
  const [shown, setShown] = useState(false)
  const label = t(shown ? 'auth.local.hidePassphrase' : 'auth.local.showPassphrase')
  const Icon = shown ? EyeOff : Eye
  return (
    <span className="relative mt-1.5 block">
      <Input {...props} type={shown ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} className={cn('h-11 w-full pr-12', className)} />
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        aria-label={label}
        className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center rounded-md text-brand-text-secondary hover:text-brand-text state-layer"
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
      </button>
    </span>
  )
}

export function LocalKeyStep({ onBack, onConnected, title, notice, entry = false, unlocking = false, autoFocusField = true }: {
  /** Shows a back button; the sign-in screen has none, since it is the first screen. */
  onBack?: () => void
  onConnected: (isNew: boolean) => void
  title: string
  /** Said under the title, e.g. why the person was sent here. */
  notice?: string
  /** First screen of the sign-in dialog: the title names the dialog and this step gets its own heading. */
  entry?: boolean
  /** Opened only to unlock the key already on this device: the button says so, not "log in". */
  unlocking?: boolean
  /** False inside UnlockHost: the dialog focuses the field itself after it recorded the control that opened it. */
  autoFocusField?: boolean
}) {
  const { login } = useAuth()
  const [connecting, setConnecting] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  // Shown next to the field and announced (role=alert), not only as a toast that disappears.
  const [error, setError] = useState<string | null>(null)
  // An existing encrypted keypair decides the copy ("crie" vs "digite").
  const [isReturning] = useState(() => hasStoredIdentity())
  // New key only: a typo here would lock the key away for good.
  const [confirmation, setConfirmation] = useState('')
  const mismatch = !isReturning && confirmation !== '' && confirmation !== passphrase
  const short = passphrase !== '' && tooShort(passphrase, isReturning)
  const strength = !isReturning && passphrase !== '' ? passwordStrength(passphrase) : null
  const canConnect = !!passphrase && !short && (isReturning || confirmation === passphrase)

  const handleConnect = async () => {
    if (!passphrase) {
      setError(isReturning ? t('auth.local.enterPassphrase') : t('auth.local.createToProtect'))
      return
    }
    if (!canConnect) return
    setConnecting(true)
    setError(null)
    try {
      // Real Ed25519 challenge-response (packages/sails-sdk/src/modules/identity.ts).
      // `passphrase` never reaches the SDK/backend — AuthContext uses it only
      // locally, to derive the AES key that encrypts the stored keypair.
      await login(passphrase)
      toast.success(t('auth.local.connected'))
      onConnected(!isReturning)
    } catch (err) {
      setError(err instanceof WrongPassphraseError ? err.message : errorMessage(err, t('auth.local.connectFailed')))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <>
      <DialogHeader className={entry ? 'text-left' : undefined}>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label={t('auth.local.back')}
            className="-ml-1 mb-1 h-8 w-8 touch:h-11 touch:w-11 flex items-center justify-center rounded-md text-brand-text-secondary hover:text-brand-text state-layer"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
        )}
        {entry ? (
          <>
            {/* pr-10: clear of the dialog's close button when the text is enlarged. */}
            <DialogTitle className="pr-10">{title}</DialogTitle>
            {notice && <p className="text-sm text-brand-text-secondary">{notice}</p>}
            <div className="flex items-center gap-1.5 pt-3">
              <h3 className="text-heading text-brand-text">{t(isReturning ? 'auth.login.headingReturning' : 'auth.login.headingNew')}</h3>
              <InfoTooltip text={t('auth.local.info')} />
            </div>
          </>
        ) : (
          <div className="flex items-center gap-1.5">
            <DialogTitle>{title}</DialogTitle>
            <InfoTooltip text={t('auth.local.info')} />
          </div>
        )}
        <DialogDescription>
          {t(unlocking ? 'auth.unlock.description' : isReturning ? 'auth.local.descriptionReturning' : 'auth.local.descriptionNew')}
        </DialogDescription>
      </DialogHeader>

      <div>
        <div>
          <span className="text-label flex items-center gap-1">
            <label htmlFor="local-key-passphrase">{isReturning ? t('auth.local.yourPassphrase') : t('auth.local.createPassphrase')}</label>
            <InfoTooltip text={t('auth.local.passphraseExplainer')} />
          </span>
          <PassphraseInput
            id="local-key-passphrase"
            value={passphrase}
            onChange={(e) => { setPassphrase(e.target.value); setError(null) }}
            onKeyDown={(e) => e.key === 'Enter' && !connecting && handleConnect()}
            placeholder={isReturning ? t('auth.local.enterPassphrase') : t('auth.local.createPassphrase')}
            aria-invalid={!!error}
            aria-describedby={error ? 'local-key-error' : undefined}
            autoComplete={isReturning ? 'current-password' : 'new-password'}
            autoFocus={autoFocusField}
          />
        </div>
        {error && <p id="local-key-error" role="alert" className="mt-1.5 text-xs text-brand-danger-fg">{error}</p>}
        {!isReturning && (
          <>
            <div role="status" className="mt-1.5 flex flex-col gap-1">
              {strength && (
                <>
                  <div aria-hidden="true" className="flex gap-1">
                    {['weak', 'medium', 'strong'].map((level, n) => <span key={level} className={`h-1 flex-1 rounded-full ${n <= ['weak', 'medium', 'strong'].indexOf(strength) ? 'bg-brand-text' : 'bg-brand-elevated'}`} />)}
                  </div>
                  <p className="text-xs font-medium text-brand-text">{t(`auth.local.strength.${strength}`)}</p>
                </>
              )}
              {short && <p className="text-xs text-brand-danger-fg">{t('auth.local.short')}</p>}
            </div>
            <div className="mt-3">
              <label htmlFor="local-key-confirm" className="text-label">{t('auth.local.confirmLabel')}</label>
              <PassphraseInput
                id="local-key-confirm"
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && !connecting && handleConnect()}
                placeholder={t('auth.local.confirmPlaceholder')}
                autoComplete="new-password"
                aria-invalid={mismatch}
                aria-describedby={mismatch ? 'passphrase-mismatch' : undefined}
              />
            </div>
            {mismatch && (
              <p id="passphrase-mismatch" role="alert" className="mt-1.5 text-xs text-brand-danger-fg">{t('auth.local.mismatch')}</p>
            )}
            <SafetyNote tone="warning" className="mt-3">
              {t('auth.local.warning')}
            </SafetyNote>
          </>
        )}
        <Button onClick={handleConnect} loading={connecting} disabled={!canConnect} className="mt-3 h-auto min-h-11 w-full whitespace-normal">
          {connecting ? t('auth.local.connecting') : t(unlocking ? 'auth.local.unlock' : isReturning ? 'auth.local.connect' : 'auth.local.connectNew')}
        </Button>
        <p className="mt-3 flex gap-2 text-xs text-brand-text-secondary">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          {t('auth.local.privacyNote')}
        </p>
      </div>
    </>
  )
}
