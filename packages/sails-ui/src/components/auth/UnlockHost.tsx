/** Mounted once: opens the local-key step over the current screen when something asks to unlock (lib/unlockRequest). */
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Dialog, DialogContent } from '../ui/dialog'
import { LocalKeyStep } from '../../pages/Login'
import { hasStoredIdentity, useAuth } from '../../context/AuthContext'
import { UNLOCK_EVENT, unlockAction, unlockFocusTarget, unlockIdentity } from '../../lib/unlockRequest'
import { toast } from '../ui/toast'
import { t } from '../../i18n'

export function UnlockHost() {
  const { keypair, user } = useAuth()
  // The participant the restored session belonged to when the unlock opened: compared once the key is unlocked.
  const restoredKey = useRef<string | null>(null)
  const userKey = user?.publicKey ?? null
  const userKeyRef = useRef(userKey)
  userKeyRef.current = userKey
  const navigate = useNavigate()
  const location = useLocation()
  const [open, setOpen] = useState(false)
  // Set when the dialog closes because the key was unlocked: the button that opened it disappears with the lock, so focus moves on.
  const unlockedRef = useRef(false)

  useEffect(() => {
    const onRequest = () => {
      const action = unlockAction({ hasKey: !!keypair, hasStoredKey: hasStoredIdentity() })
      if (action === 'open') { restoredKey.current = userKeyRef.current; setOpen(true) }
      else if (action === 'login') navigate('/login', { state: { from: location.pathname } })
    }
    window.addEventListener(UNLOCK_EVENT, onRequest)
    return () => window.removeEventListener(UNLOCK_EVENT, onRequest)
  }, [keypair, navigate, location.pathname])

  useEffect(() => {
    if (!keypair || restoredKey.current === null) return
    const outcome = unlockIdentity(restoredKey.current, userKey)
    if (outcome === 'unknown') return
    restoredKey.current = null
    if (outcome === 'different') {
      setOpen(false)
      toast.warning(t('auth.unlock.otherKey'))
      navigate('/', { replace: true })
    }
  }, [keypair, userKey, navigate])

  return (
    <Dialog open={open && !keypair} onOpenChange={setOpen}>
      <DialogContent
        // The field is focused here, not with autoFocus: Radix skips its open handler when focus is already inside, and the opener would never be recorded.
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.target as HTMLElement).querySelector<HTMLElement>('input[type="password"]')?.focus() }}
        onCloseAutoFocus={(e) => {
          if (!unlockedRef.current) return // cancel: the opener is still there and gets the focus back
          unlockedRef.current = false
          const target = unlockFocusTarget<HTMLElement>((sel) => document.querySelector<HTMLElement>(sel))
          if (target) { e.preventDefault(); if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1'); target.focus() }
        }}
        className="max-w-sm max-md:inset-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:content-start max-md:border-0">
        <LocalKeyStep unlocking autoFocusField={false} title={t('auth.unlock.action')} onBack={() => setOpen(false)} onConnected={() => { unlockedRef.current = true; setOpen(false) }} />
      </DialogContent>
    </Dialog>
  )
}
