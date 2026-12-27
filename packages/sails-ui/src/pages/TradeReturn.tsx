import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { checkEscrowSigningReturn, escrowSigningRequestDigest } from '@satsails/p2p-trading-sdk'
import { readEscrowSigningFragment } from '../../../sails-sdk/src/modules/escrow-signing-transport'
import { useAuth } from '../context/AuthContext'
import { resolveGen2Return } from '../lib/gen2Return'
import { t } from '../i18n'

/**
 * The fixed address the escrow signer returns to (`/trade#res=…`). It checks the answer against what this tab asked for,
 * then goes back to the SAME trade; the trade page reads the kept answer and sends it to the node. Shows only the loading text.
 */
export function TradeReturn() {
  const navigate = useNavigate()
  const { user, restoring } = useAuth()
  const done = useRef(false)
  const answer = useRef<ReturnType<typeof resolveGen2Return> | null>(null)
  useEffect(() => {
    // Strict Mode runs effects twice in development: the second read would find the round already answered.
    if (!done.current) {
    done.current = true
    const r = resolveGen2Return(sessionStorage, location.hash, location.origin, location.pathname, {
      readFragment: readEscrowSigningFragment,
      check: checkEscrowSigningReturn,
      digest: escrowSigningRequestDigest,
    })
    answer.current = r
    }
    if (restoring || !answer.current) return // a cookie session is still being asked of the node
    const r = answer.current
    // A full page load drops the in-memory session by design (the key stays encrypted at rest): ask to sign in, then land on the same trade, where the kept answer is sent.
    const to = 'tradeId' in r ? `/trade/${r.tradeId}` : '/'
    if (!user && 'tradeId' in r) navigate('/login', { replace: true, state: { from: to } })
    else navigate(to, { replace: true, state: { gen2Return: r.kind } })
  }, [navigate, user, restoring])
  return <div className="text-center py-16 text-brand-text-muted">{t('common.loading')}</div>
}
