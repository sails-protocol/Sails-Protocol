/**
 * The step between accepting an offer and creating the escrow: the seller sends the payment details on the encrypted
 * chat, each party checks the terms on this device and signs the two commitment digests (lib/commitment.ts).
 * Renders nothing once the pair is COMMITTED or the rail does not ask for it; the host then shows its usual card.
 */
import { useEffect, useState } from 'react'
import {
  newPaymentDestinationSalt, prepareCommitmentPair, sealPaymentDestination,
  type CommitmentPairListing, type CommitmentTerms, type Ed25519Keypair, type Trade,
} from '@satsails/p2p-trading-sdk'
import { Alert } from '../ui/alert'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { ConfirmActionDialog } from '../ui/ConfirmActionDialog'
import { sailsClient } from '../../lib/sailsClient'
import { formatUsdExact } from '../../lib/format'
import {
  DESTINATION_FIELDS, checkTerms, instructionOf, livePair, proposalBody, readDestination, rebuildPair, signPrepared,
  rememberSigned, offerCapacity, needsCapacity, optionLabel, destinationLines, type SealedMessage,
} from '../../lib/commitment'
import { t, type MessageKey } from '../../i18n'

interface Props {
  trade: Trade
  userId: string
  keypair: Ed25519Keypair
  counterpartyKey: string
  messages: SealedMessage[]
  /** Sends one already encrypted message on the trade chat. */
  sendSealed: (content: string) => void
  onReady: () => void
  /** The way out while nothing is deposited; given only when the trade may be cancelled. */
  onCancelTrade?: () => void
}

type Node =
  | { kind: 'loading' }
  | { kind: 'failed'; code: string }
  | { kind: 'open'; terms: CommitmentTerms; pair: CommitmentPairListing | null }

const codeOf = (err: unknown): string => (err as { code?: string } | null)?.code ?? 'NETWORK'
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const time = (iso: string) => new Date(iso).toLocaleTimeString()

export function CommitmentStep({ trade, userId, keypair, counterpartyKey, messages, sendSealed, onReady, onCancelTrade }: Props) {
  const [node, setNode] = useState<Node>({ kind: 'loading' })
  const [tick, setTick] = useState(0)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [signError, setSignError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const pair = livePair(await sailsClient.openp2p.getCommitmentPairs(trade.id))
      if (pair?.state === 'COMMITTED') { if (!cancelled) onReady(); return }
      const terms = await sailsClient.openp2p.getCommitmentTerms(trade.id)
      if (!cancelled) setNode({ kind: 'open', terms, pair })
    })().catch((err) => {
      if (cancelled) return
      if (codeOf(err) === 'E25_RAIL_NOT_ENABLED') onReady()
      // A passing failure of a later poll keeps what is on screen; a replaced offer does not.
      else setNode((prev) => (prev.kind === 'open' && codeOf(err) !== 'E25_OFFER_ENVELOPE_INVALID' ? prev : { kind: 'failed', code: codeOf(err) }))
    })
    return () => { cancelled = true }
  }, [trade.id, tick])

  // The counterparty's signature arrives with no event of its own.
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 15_000)
    return () => clearInterval(timer)
  }, [])

  const frame = (children: React.ReactNode) => (
    <section aria-label={t('commitment.title')} className="flex flex-col gap-3 rounded-lg border border-brand-border-subtle bg-brand-surface p-4">
      <h2 className="text-sm font-semibold text-brand-text">{t('commitment.title')}</h2>
      <p className="text-body-sm text-brand-text-secondary">{t('commitment.noFunds')}</p>
      {children}
      {onCancelTrade && (
        <button type="button" onClick={onCancelTrade} className="min-h-11 w-fit rounded-sm px-1 text-sm text-brand-text-secondary underline underline-offset-4 hover:text-brand-text">
          {t('trade.action.cancelTrade')}
        </button>
      )}
    </section>
  )

  if (node.kind === 'loading') return frame(<p role="status" className="text-sm text-brand-text-secondary">{t('commitment.loading')}</p>)
  if (node.kind === 'failed') {
    return frame(<Alert tone="warning">{node.code === 'E25_OFFER_ENVELOPE_INVALID' ? t('commitment.offerChanged') : t('commitment.loadFailed', { code: node.code })}</Alert>)
  }

  const { terms, pair } = node
  const check = checkTerms(terms, { trade, userId, myKey: hexOf(keypair.publicKey), counterpartyKey })
  if (!check.ok) return frame(<Alert tone="danger">{t('commitment.badTerms', { field: check.field })}</Alert>)
  const { party } = check
  const method = terms.trade.paymentMethod
  const formFields = DESTINATION_FIELDS[method]
  if (!formFields) return frame(<Alert tone="warning">{t('commitment.methodUnsupported')}</Alert>)

  const destination = readDestination(terms, messages, trade.sellerId, keypair, party)
  const instruction = instructionOf(method, fields)

  const send = () => {
    if (!instruction) return
    sendSealed(JSON.stringify(sealPaymentDestination(terms, newPaymentDestinationSalt(), instruction, keypair)))
    setEditing(false)
  }

  if (party.seller && (destination.kind !== 'ok' || editing)) {
    return frame(
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); send() }}>
        <p className="text-sm text-brand-text">{t('commitment.destination.send')}</p>
        {formFields.map((f) => (
          <label key={f.key} className="flex flex-col gap-1 text-sm text-brand-text">
            {t(`commitment.field.${f.key}` as MessageKey)}
            {f.options ? (
              <select value={fields[f.key] ?? ''} onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })} className="min-h-11 rounded-md border border-brand-border bg-brand-surface px-3 text-field">
                <option value="" disabled />
                {f.options.map((o) => <option key={o} value={o}>{optionLabel(o)}</option>)}
              </select>
            ) : (
              <Input value={fields[f.key] ?? ''} onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })} autoComplete="off" spellCheck={false} className="min-h-11 text-field" />
            )}
          </label>
        ))}
        <Button type="submit" disabled={!instruction} className="min-h-11 w-fit">{t('commitment.destination.submit')}</Button>
      </form>,
    )
  }

  if (destination.kind === 'none') return frame(<Alert tone="info">{t('commitment.destination.waiting')}</Alert>)
  if (destination.kind === 'refused') return frame(<Alert tone="danger">{t(`commitment.destination.${destination.reason}` as MessageKey)}</Alert>)

  const change = party.seller && !pair
    ? <Button variant="ghost" className="min-h-11 w-fit" onClick={() => setEditing(true)}>{t('commitment.destination.change')}</Button>
    : null
  const mySignature = pair?.signed[party.role]

  if (pair && mySignature) return frame(<Alert tone="info">{t('commitment.waiting.countersign', { time: time(pair.expiresAt) })}</Alert>)
  if (!pair && party.role === 'maker') return frame(<><Alert tone="info">{t('commitment.waiting.proposal')}</Alert>{change}</>)

  // From here this device has something to sign: the taker's proposal, or the maker's answer to it.
  let prepared: ReturnType<typeof rebuildPair> = null
  try {
    prepared = pair
      ? rebuildPair(terms, pair, destination.salt, destination.instruction)
      : prepareCommitmentPair(terms, destination.salt, destination.instruction)
  } catch {
    prepared = null
  }
  if (!prepared) {
    return frame(<Alert tone="danger">{pair ? t('commitment.mismatch', { time: time(pair.expiresAt) }) : t('commitment.badTerms', { field: 'terms' })}</Alert>)
  }
  const signing = prepared

  const sign = async () => {
    setBusy(true)
    setSignError(null)
    try {
      rememberSigned(signing)
      if (pair) {
        const send = () => sailsClient.openp2p.signCommitmentPair(pair.pairId, { idempotencyKey: `sign:${pair.pairId}:${party.role}`, ...signPrepared(signing, keypair) })
        await send().catch(async (err) => {
          // First deal on this Offer revision: declare its capacity (shown in the dialog), then sign again.
          if (!needsCapacity(party.role, codeOf(err))) throw err
          await sailsClient.liquidity.declareOfferCapacity(offerCapacity(terms, keypair))
          await send()
        })
      } else await sailsClient.openp2p.proposeCommitmentPair(trade.id, proposalBody(signing, keypair))
    } catch (err) {
      setSignError(codeOf(err))
    } finally {
      setBusy(false)
      setConfirming(false)
      setTick((n) => n + 1)
    }
  }

  const summary = [
    { label: t('commitment.dialog.amount'), value: `${signing.trade.amount} ${signing.trade.asset}` },
    { label: t('commitment.dialog.price'), value: formatUsdExact(signing.trade.priceUsd) },
    { label: t('commitment.dialog.method'), value: method },
    ...destinationLines(destination.instruction),
    { label: t('commitment.dialog.fee'), value: `${+(Number(terms.feePolicy.protocolFeeRate) * 100).toFixed(6)}% (${optionLabel(terms.feePolicy.payerModel)})` },
    { label: t('commitment.dialog.arbitration'), value: terms.arbitration.policy.capability === 'FIXED_ARBITER_COMMITMENT' ? t('commitment.dialog.arbitrationFixed') : terms.arbitration.policy.capability },
    ...(party.role === 'maker' ? [{ label: t('commitment.dialog.capacity'), value: `${terms.offerEnvelope.maxAmount} ${terms.offerEnvelope.asset}` }] : []),
  ]

  return frame(
    <>
      {signError && <Alert tone="danger" live>{signError === 'E25_OFFER_ENVELOPE_INVALID' ? t('commitment.offerChanged') : t('commitment.signFailed', { code: signError })}</Alert>}
      <Button className="min-h-11 w-fit" disabled={busy} onClick={() => setConfirming(true)}>{t('commitment.review')}</Button>
      {change}
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('commitment.dialog.title')}
        summary={summary}
        consequence={t('commitment.dialog.consequence')}
        confirmLabel={t('commitment.dialog.confirm')}
        onConfirm={() => void sign()}
        busy={busy}
      />
    </>,
  )
}
