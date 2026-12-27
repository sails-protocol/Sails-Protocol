import { isBankMethod, markPaidNoteKey, releaseCheckKeys } from '../lib/paymentCheck'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useNavigate, useLocation } from 'react-router'
import { toast as appToast } from '../components/ui/toast'
import type { Trade as SdkTrade, Escrow as SdkEscrow, EscrowPendingTransaction, WebSocketChannel, Dispute } from '@satsails/p2p-trading-sdk'
import { encryptChatMessage, SigningIntentVerificationError, SailsNotFoundError, type CommitmentPairListing } from '@satsails/p2p-trading-sdk'
import type { EscrowStatus, Message, User } from '../types'
import { useAuth, WrongPassphraseError } from '../context/AuthContext'
import { useEscrowKey } from '../hooks/useEscrowKey'
import { useTradeLockSync } from '../hooks/useTradeLockSync'
import { canRecordPayout, payoutRecordPending, signingViewer } from '../lib/payoutRecord'
import { PayoutRecordCard } from '../components/trade/PayoutRecordCard'
import { classifySigningWatchError, classifyPendingTransactionError } from '../lib/escrowErrorClassification'
import { checkMultisigPending, MultisigSigningIntentError } from '../lib/multisigSigningIntent'
import { assertOwnDestination } from '../lib/signingDestination'
import { deriveSigningRequest, roundSnapshotChanged, signingActionLabel, unknownSignerLabel, type RoundSnapshot, type SigningVerification } from '../lib/signingRequest'
import { sailsClient, GEN2_RAIL } from '../lib/sailsClient'
import { disputeFieldsOf } from '../lib/reputation'
import { chatSendMode, toUiMessage, toUiMessageFromEvent } from '../lib/tradeMessages'
import { EscrowCountdown } from '../components/trade/EscrowCountdown'
import { CurrentActionCard } from '../components/trade/CurrentActionCard'
import { CommitmentStep } from '../components/trade/CommitmentStep'
import { commitmentGate } from '../lib/commitmentGate'
import { requestUnlock } from '../lib/unlockRequest'
import { canSignCommitment, committedDestination, livePair, readSigned, destinationLines } from '../lib/commitment'
import { Alert } from '../components/ui/alert'
import { runTradeAction, toastWhile } from '../lib/tradeAction'
import { SigningRequestCard } from '../components/trade/SigningRequestCard'
import { TradeHeader } from '../components/trade/TradeHeader'
import { TradeAmountsStrip } from '../components/trade/TradeAmountsStrip'
import { TradeRail } from '../components/trade/TradeRail'
import { TradeSpecs, type SpecGroup, type SpecRow } from '../components/trade/TradeSpecs'
import { PaymentInstructions } from '../components/trade/PaymentInstructions'
import { PayoutAddressForm } from '../components/trade/PayoutAddressForm'
import { FundingInstructionCard } from '../components/trade/FundingInstructionCard'
import { EscrowDepositsSection } from '../components/trade/EscrowDepositsSection'
import { Gen2EscrowPanel } from '../components/trade/Gen2EscrowPanel'
import { SpendReportChannel } from '../components/trade/SpendReportChannel'
import { depositsReadShown } from '../lib/depositStatus'
import { deriveFundingInstruction, deriveFundingRecordRows, lockRefusalMessage } from '../lib/fundingInstruction'
import { batonLabel, awaitsEscrow, canCancelTrade, custodyModelLabel, deriveTradeState, ESCROW_STATE_LABEL, payoutTxLabel, assetLabelKey, payLabelKey, receiveLabelKey } from '../lib/tradeState'
import { TradeParties } from '../components/trade/TradeParties'
import { TradeDisputePanel } from '../components/trade/TradeDisputePanel'
import { disputeOpenedByKey } from '../lib/disputeReasonTitle'
import type { DisputeNotice } from '../components/trade/DisputeAppealBlock'
import { deriveAppealBlock, parseAppealView, submitFailure, type AppealViewState } from '../lib/disputeAppeal'
import { demoAppealViewOf, demoFeeBreakdownOf, isDemoMode } from '../lib/demoMarkers'
import { demoTradePaymentMethodOf } from '../lib/demoHooks'
import { ChatWindow } from '../components/chat/ChatWindow'
import { AgentRiskCard } from '../components/agent/AgentRiskCard'
import { RateCounterpartyCard, type RateCounterpartyCopy } from '../components/trade/RateCounterpartyCard'
import { isAlreadyRatedError, readRated, saveRated, sessionStore, type RatedMemory, type RatingInput } from '../lib/rating'
import { errorMessage } from '../lib/errors'
import { Button, buttonVariants } from '../components/ui/button'
import { StateBlock } from '../components/ui/StateBlock'
import { cn } from '../lib/utils'
import { Textarea } from '../components/ui/textarea'
import { ConfirmActionDialog } from '../components/ui/ConfirmActionDialog'
import { Lock, Banknote, ArrowLeft, ChevronRight, MessageSquare } from 'lucide-react'
import { formatAmount, formatDateTime, formatUsdExact } from '../lib/format'

/** A crypto quantity in the interface language ("0,01" in pt-BR), never the raw number string. */
const qty = (v: number | string) => (Number.isFinite(Number(v)) ? formatAmount(Number(v)) : String(v))
import { detectRiskLocally } from '../lib/socialEngineering'
import { ASSET_LABELS, ASSET_SHORT_LABELS, DISPUTE_RULING_LABEL, ESCROW_TYPE_LABEL, PAYMENT_METHOD_LABELS } from '../lib/labels'
import { AssetNetworkLabel } from '../components/ui/AssetIcon'
import { getLocale, t } from '../i18n'
import { FaqLink } from '../components/faq/FaqLink'
import { protocolFeeRateLabel } from '../lib/faq'
import { escrowTypeToCreate } from '../lib/gen2Create'
import { FeeBreakdown } from '../components/ui/FeeBreakdown'
import { SimulatedBadge } from '../components/ui/SimulatedBadge'
import { AsideResizer, useTradeAsideWidth } from '../components/trade/AsideResizer'
import { SafetyCenterLink } from '../components/safety/SafetyCenterLink'

// Sails Core Implementation Program M8-R2 (Destination Authority
// Conformance, 2026-09-11, docs/DESTINATION_AUTHORITY_ARCHITECTURE.md) —
// this page used to select one of several hardcoded demo payout
// addresses here and pass it as the release destination. That was Model
// E (caller-supplied execution-time destination), the exact pattern that
// architecture document adversarially rejects: the seller (who triggers
// release) has no Destination Authority over the buyer's own funds.
// Removed entirely — handleReleaseFunds() below no longer supplies a
// toAddress at all; the server always resolves the buyer's own
// registered PayoutAddress (see the "Payout address" card further down,
// which lets the buyer register it via sailsClient.settlement.setPayoutAddress()).

// decryptIncoming/toUiMessage/toUiMessageFromEvent moved to
// lib/tradeMessages.ts (2026-08-11, codebase-quality pass) — pure
// transforms, no React state, no reason to live inside the page.
// AUTO_RULING_LABEL and the dispute-rendering block moved into
// components/trade/TradeDisputePanel.tsx the same day.

// Missão 11 Fase 9.3.5 — identity.get() was narrowed to PublicParticipant
// (INV-OP-10: no reputation stats/bookkeeping on a public identity
// lookup — docs/PROTOCOL_INVARIANTS.md). reputationScore/totalTrades/
// disputeCount now come from their own canonical, already-public source,
// reputation.get(), fetched alongside. totalVolumeBtc/createdAt have no
// public source anymore (identity.get() never re-adds them, and
// ReputationScore doesn't carry a BTC-volume figure — cumulativeFeesObserved
// is a fee total, not a volume one); placeholders below are safe because
// TradeParties.tsx's PartyRow never actually renders either field for a
// trade's buyer/seller — only displayName, the trust line's
// reputationScore/totalTrades/disputeCount, and verified matter there.
function toParticipantUser(
  p: Awaited<ReturnType<typeof sailsClient.identity.get>>,
  rep: Awaited<ReturnType<typeof sailsClient.reputation.get>>,
): User {
  return {
    id: p.id, publicKey: p.publicKey, displayName: p.displayName, peerId: p.peerId,
    // ReputationScore's real fields are `total`/`disputeRate`, not
    // `reputationScore`/`disputeCount` — the SDK type was wrong about
    // this since its first commit (fixed Missão 11 Fase 9.3.6, contract
    // integrity pass: packages/sails-sdk/src/types.ts now matches
    // reputation.service.ts's real getScore() response exactly). This
    // page's own local `User` type still wants a `disputeCount` count,
    // not a rate — recovered exactly from disputeRate * totalTrades,
    // the same arithmetic the server used to produce disputeRate in the
    // first place, not a compensation for a broken contract.
    reputationScore: rep.total, totalTrades: rep.totalTrades,
    // The count is no longer recovered from the old rate: the node's own metric (disputedTrades/disputeBase/disputeRateByTrade) is read, or the line stays neutral.
    disputeCount: 0,
    ...disputeFieldsOf(rep),
    totalVolumeBtc: 0, verified: p.verified, createdAt: '',
  }
}

// Escrow types with a client-signed release/refund round (useEscrowKey.ts).
const CLIENT_SIGNING_ESCROW_TYPES = new Set(['MULTISIG', 'LIGHTNING_HODL', 'SAFE_GUARD_EVM'])
// Client-signing types this interface cannot sign (no verify-then-sign yet): never start a round for them.
const UNSIGNABLE_ESCROW_TYPES = new Set(['LIGHTNING_HODL', 'SAFE_GUARD_EVM'])
const TERMINAL_ESCROW_STATUSES = new Set(['COMPLETED', 'REFUNDED', 'SPLIT'])
const PENDING_POLL_MS = 15_000
const ROUND_KINDS = new Set<string>(['release', 'refund', 'split'])

// Chat system rows for escrow state changes this client observed (a WS frame
// refetch or the viewer's own action) — composed from refetched state, never
// counterparty text. Not persisted: a reload starts from the recorded state.
const systemText = (s: EscrowStatus): string | undefined =>
  s === 'PAYMENT_PENDING' ? t('trade.system.paymentPending', { state: ESCROW_STATE_LABEL.PAYMENT_PENDING })
    : s === 'DISPUTED' ? t('trade.system.disputed')
    : ESCROW_STATE_LABEL[s]

// What a confirmation dialog was opened for. The dialog renders from this
// snapshot and the confirm handler compares the re-read round against it.
type RoundDialog = { kind: 'sign' | 'cancel'; round: RoundSnapshot; escrowStatus: string; summary: { label: string; value: string }[] }

type PendingState =
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; tx: EscrowPendingTransaction }

// Read-only: is a signing round in flight for this escrow? Never signs.
async function readPending(e: SdkEscrow): Promise<PendingState> {
  if (!CLIENT_SIGNING_ESCROW_TYPES.has(e.type)) return { status: 'none' }
  try {
    return { status: 'ready', tx: await sailsClient.settlement.getPendingTransaction(e.id) }
  } catch (err) {
    if (classifyPendingTransactionError(err) === 'absence') return { status: 'none' }
    return { status: 'error' }
  }
}

function signingErrorMessage(err: unknown): string {
  if (err instanceof SigningIntentVerificationError) return t('trade.sign.mismatch')
  if (err instanceof MultisigSigningIntentError) return t('trade.sign.cannotCheck', { reason: err.userMessage })
  if (err instanceof WrongPassphraseError) return err.message
  // The server may store the signature before a later step fails, so never claim nothing was sent.
  return t('trade.sign.maybeRecorded')
}

async function fetchParticipantUser(participantId: string): Promise<User> {
  const [p, rep] = await Promise.all([
    sailsClient.identity.get(participantId),
    sailsClient.reputation.get(participantId),
  ])
  return toParticipantUser(p, rep)
}

/** One screen per trade: whatever an action returns late lands on an unmounted screen, never on another trade. */
export function Trade() {
  const { id } = useParams()
  return <TradeScreen key={id} />
}

function TradeScreen() {
  const { id } = useParams()
  const shown = useRef(true)
  useEffect(() => { shown.current = true; return () => { shown.current = false } }, [])
  // Every toast of this screen goes through this: a late success or failure of a trade left behind says nothing.
  const toast = useMemo(() => toastWhile(() => shown.current, appToast), [])
  const navigate = useNavigate()
  const location = useLocation()
  const { user, keypair, encryptionKey } = useAuth()
  const { submitEscrowKeyIfNeeded, signVerifiedMultisigPending, recordPayoutDestination } = useEscrowKey(encryptionKey)
  // Counterparty rating (reputation.rate()). `rated` is remembered for this tab only (lib/rating.ts);
  // the server stays the judge ("already rated").
  const [rated, setRated] = useState<RatedMemory | null>(() => (id ? readRated(sessionStore(), id) : null))
  const [submittingRating, setSubmittingRating] = useState(false)
  const [ratingError, setRatingError] = useState<string | null>(null)
  useEffect(() => { setRated(id ? readRated(sessionStore(), id) : null); setRatingError(null) }, [id])

  // P3-F04 (Pre-M3 Reality Gate, 2026-09-13) — corrected. These two call
  // sites are speculative/idempotent background calls, and a genuine
  // "nothing to do" (useEscrowKey.ts's own SailsNotFoundError → null
  // path, P3-F03) correctly never reaches this catch at all. What
  // previously reached here — and was silently dropped, no toast, no
  // log, indistinguishable from "nothing to do" — included a session
  // that expired mid-trade (401), a wrong-actor rejection (403), a
  // network failure, a timeout, or a real server error. Absence ≠
  // Failure ≠ Unknown: only a genuine absence (already filtered out
  // before this function is ever called) may be silent; every other
  // outcome must be visible, even though none of these calls are
  // required for the page to keep rendering. `WrongPassphraseError`
  // keeps its own specific message; every other real error gets a
  // generic-but-honest one rather than none at all.
  // PRE-M3-REALITY-GATE-1-R1 (2026-09-13) — the actual instanceof
  // classification now lives in the pure, dependency-free
  // classifySigningWatchError() (lib/escrowErrorClassification.ts) so it
  // can be unit-tested directly (this page can't be rendered —
  // packages/sails-ui has no test runner configured, TD#62/#63). This
  // function still owns the toast text/side effect; the remaining toast
  // strings below are byte-for-byte unchanged from before that refactor.
  //
  // Mission 3 Slice 1 (2026-09-14, docs/PARTNER_WALLET_INTEGRATION_IDENTITY_CONTINUITY.md
  // §11/§15) — the 'session-expired' case that used to live here (a local
  // toast only, page stayed put with a now-dead session) is REMOVED, not
  // just silenced: AuthContext.tsx's new app-wide onSessionExpired
  // interceptor now reacts to the SAME underlying SailsAuthError with a
  // strictly better outcome (clears the stale session AND redirects to
  // /login with a real path back to this exact trade), superseding this
  // local toast rather than duplicating it. Every other case here is
  // UNCHANGED — SailsForbiddenError/WrongPassphraseError/unknown are not
  // session expiries and must keep their own distinct, local reactions.
  const ignoreExceptWrongPassphrase = (err: unknown) => {
    switch (classifySigningWatchError(err)) {
      case 'wrong-passphrase':
        toast.error((err as WrongPassphraseError).message)
        break
      case 'session-expired':
        break // handled globally — see this function's own comment above
      case 'forbidden':
        toast.error(t('trade.sign.forbidden'))
        break
      default:
        toast.error(t('trade.sign.keyRegisterFailed'))
    }
  }

  const [trade, setTrade] = useState<SdkTrade | null>(null)
  // Gen-2: the escrow panel reports that the release is on the network, so the headline stops saying "waiting for the seller".
  const [gen2ReleaseSent, setGen2ReleaseSent] = useState(false)
  const [gen2SpendSeen, setGen2SpendSeen] = useState(false) // the node's own sighting of the spend (picks the text of a refused mark or dispute)
  const [gen2MySignTurn, setGen2MySignTurn] = useState(false)
  // Gen-2 buyer: held back until the node says both destinations are authorized (unknown counts as held back).
  const [gen2Actors, setGen2Actors] = useState<Array<'buyer' | 'seller'>>([])
  const [gen2PayGate, setGen2PayGate] = useState<'open' | 'mine' | 'other' | 'refund' | 'choose' | 'wait' | 'hold' | 'blocked' | 'unproven' | 'refundSigned' | 'signedByMe' | 'loading'>('loading')
  const [gen2RefundRecorded, setGen2RefundRecorded] = useState(false) // a refund spend of the locked funds is stored: nobody waits for the payment mark any more
  const [escrow, setEscrow] = useState<SdkEscrow | null>(null)
  useEffect(() => { setGen2PayGate('loading'); setGen2RefundRecorded(false) }, [escrow?.id])
  const [buyer, setBuyer] = useState<User | null>(null)
  const [seller, setSeller] = useState<User | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [historyRead, setHistoryRead] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<'notFound' | 'failed' | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // The trade this screen already shows: a re-read of the same trade (the escrow appeared, a retry) refreshes in place. Unmounting the whole page for it would drop the focus of someone typing in the chat.
  const shownIdRef = useRef<string | null>(null)
  // The trade chat link: a sealed message leaves only while it is open; the screen always says which state it is in.
  const [chatState, setChatState] = useState<'connecting' | 'open' | 'failed'>('connecting')
  const [acting, setActing] = useState(false)
  // The last failed action stays on the card (a toast alone vanishes and leaves the card unexplained); cleared on the next try or when the trade changes.
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmRelease, setConfirmRelease] = useState(false)
  // The other one-way steps with a confirmation (release has its own flag above).
  const [confirmStep, setConfirmStep] = useState<'markPaid' | 'contest' | 'appeal' | 'cancelTrade' | 'refund' | 'expiry' | null>(null)
  // What the contest/appeal dialog shows, frozen when it opens: the dispute changes under it once the step is sent.
  const [disputeSummary, setDisputeSummary] = useState<{ label: string; value: string }[]>([])
  const [pending, setPending] = useState<PendingState>({ status: 'none' })
  const [roundDialog, setRoundDialog] = useState<RoundDialog | null>(null)
  const [showDisputeForm, setShowDisputeForm] = useState(false)
  const [focusDispute, setFocusDispute] = useState(false)
  // After the terms are signed or the escrow is created the button that did it is gone: focus goes to the next step.
  const [focusStep, setFocusStep] = useState(false)
  const stepRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!focusStep) return
    setFocusStep(false)
    ;(stepRef.current ?? document.getElementById('main-content'))?.focus()
  }, [focusStep])
  const aside = useTradeAsideWidth()
  const [disputeReason, setDisputeReason] = useState('')
  // RFC-021 D6/D7/D8 — evidence/contest/appeal are real, trade-party-only
  // actions (dispute.service.ts rejects anyone whose id isn't
  // trade.buyerId/sellerId with a real 403) — deliberately NOT offered on
  // Disputes.tsx's arbiter console, which has no standing to call them.
  // Shares `acting`/withGuard with the escrow actions below, not a
  // separate loading flag.
  const [evidenceNote, setEvidenceNote] = useState('')
  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1 (item 37, 2026-09-13) — one
  // idempotency key per genuinely-new evidence-submission intent, reused
  // across a manual retry of the SAME attempt (e.g. clicking "Enviar"
  // again after a network error), regenerated whenever the note text
  // itself changes. See `sailsClient.settlement.submitDisputeEvidence()`'s
  // own doc comment for the full contract this closes — submitEvidence()
  // had no idempotency at all before this mission (a retry could append
  // a duplicate evidence entry and re-trigger QVAC auto-resolution).
  const evidenceIdempotencyKeyRef = useRef<string>(crypto.randomUUID())
  useEffect(() => {
    evidenceIdempotencyKeyRef.current = crypto.randomUUID()
  }, [evidenceNote])
  // C12 contest view (lib/disputeAppeal.ts). Demo: the demo backend's fixture, through demoMarkers. Real: read only
  // if the SDK ever exposes getAppealView (LOOSE_WIRES.disputeAppealView); today it does not, so the view is null
  // and the page never infers the rules.
  const [appealViewRead, setAppealViewRead] = useState<AppealViewState>(null)
  const [appealViewKey, setAppealViewKey] = useState(0)
  const [disputeNotice, setDisputeNotice] = useState<DisputeNotice | null>(null)
  const currentDispute = escrow?.disputes?.[0] ?? null
  const demoAppealView = demoAppealViewOf(currentDispute)
  useEffect(() => {
    const read = (sailsClient.settlement as { getAppealView?: (disputeId: string) => Promise<unknown> }).getAppealView
    if (!currentDispute || !read) { setAppealViewRead(null); return }
    let cancelled = false
    setAppealViewRead('loading')
    read.call(sailsClient.settlement, currentDispute.id)
      .then((raw) => { if (!cancelled) setAppealViewRead(parseAppealView(raw) ?? 'error') })
      .catch(() => { if (!cancelled) setAppealViewRead('error') })
    return () => { cancelled = true }
  }, [currentDispute?.id, currentDispute?.status, currentDispute?.appealRound, appealViewKey])
  const appealView: AppealViewState = demoAppealView ?? appealViewRead
  // A shown deadline reached zero with the screen open: re-read silently (the backend decides; this only refreshes).
  const escrowId = escrow?.id
  const rereadOnDeadline = useCallback(() => {
    if (!escrowId) return
    sailsClient.settlement.get(escrowId).then((e) => { setEscrow(e); setAppealViewKey((k) => k + 1) }).catch(() => {})
  }, [escrowId])
  // The Gen-2 panel saw the escrow closed before this page did: read it again so the headline matches the panel.
  const rereadEscrow = useCallback(() => {
    if (!escrowId) return
    sailsClient.settlement.get(escrowId).then(setEscrow).catch(() => {})
  }, [escrowId])
  // Opt-in per BACKLOG.md's own note on chat-encryption.ts — encrypting
  // by default would silently change behaviour for every existing
  // plaintext history, so this starts off and only the sender's own new
  // messages are affected.
  const [encryptionEnabled, setEncryptionEnabled] = useState(false)
  // Real presence (2026-08-02) — null until a USER_ONLINE/USER_OFFLINE
  // frame for the counterparty specifically has actually arrived over
  // this trade's chat WebSocketChannel (chat.routes.ts broadcasts these
  // on room join/leave/socket close) — see UserAvatar.tsx's own comment
  // on why null is a distinct "not yet observed" state, never guessed.
  const [counterpartyOnline, setCounterpartyOnline] = useState<boolean | null>(null)
  const channelRef = useRef<WebSocketChannel | null>(null)
  const retryChatRef = useRef<(() => Promise<void>) | null>(null) // set by the load effect once it has the parties; retries only the chat
  // Both retry buttons (the chat window and the commitment step) restart only the chat; the whole page reloads only before the load effect has set it.
  // A click while a retry is still running is ignored: two overlapping retries would each open a channel and the first would be left open.
  const retryingChatRef = useRef(false)
  const retryChat = () => {
    if (!retryChatRef.current) { setReloadKey((k) => k + 1); return }
    if (retryingChatRef.current) return
    retryingChatRef.current = true
    void retryChatRef.current().catch(() => setChatState('failed')).finally(() => { retryingChatRef.current = false })
  }
  // M8-R2 (2026-09-11) — the buyer's own registered payout destination
  // for this trade's asset. null means "checked, none registered yet"
  // (getPayoutAddress() 404s — see this page's own fetch effect below),
  // distinct from undefined ("not checked yet"), the same non-guessed-
  // state discipline UserAvatar.tsx already uses for presence.
  const [payoutAddress, setPayoutAddress] = useState<{ address: string } | null | undefined>(undefined)
  const [payoutAddressInput, setPayoutAddressInput] = useState('')
  const [savingPayoutAddress, setSavingPayoutAddress] = useState(false)
  // A failed check (network, 5xx, ...) is not "no address": the address stays unknown.
  const [payoutCheckFailed, setPayoutCheckFailed] = useState(false)
  const [payoutCheckRun, setPayoutCheckRun] = useState(0)
  const [chatOpen, setChatOpen] = useState(false)
  // The trade whose commitment step is settled (COMMITTED, or the rail does not ask for it).
  const [committedTradeId, setCommittedTradeId] = useState<string | null>(null)
  const [committed, setCommitted] = useState<CommitmentPairListing | null>(null)
  // After the commitment, what to pay comes from the signed pair, never from the offer's free text.
  useEffect(() => {
    setCommitted(null)
    if (!id || !user || !(escrow || committedTradeId) || !canSignCommitment() || isDemoMode()) return
    let cancelled = false
    sailsClient.openp2p.getCommitmentPairs(id).then((pairs) => { if (!cancelled) setCommitted(livePair(pairs)) }).catch(() => {})
    return () => { cancelled = true }
  }, [id, user, escrow?.id, committedTradeId])
  const disputeTriggerRef = useRef<HTMLButtonElement>(null)
  const restoreDisputeFocusRef = useRef(false)
  // Last escrow status seen; undefined until the first load settles (that load is the baseline, not a change).
  const lastEscrowStatusRef = useRef<string | null | undefined>(undefined)

  // Real fetch — openp2p.getTrade() + identity.get() for both real
  // parties + settlement.get() for the real escrow (if one exists yet)
  // + real chat history. Independent of how the page was reached (a
  // fresh POST /v1/openp2p/trades navigation, a bookmark, or a refresh)
  // — no client-only mock construction left (buildTrade.ts, replaced).
  useEffect(() => {
    if (!id) return
    // getTrade() needs a session; a logged-out visitor gets the connect prompt below, not an error.
    if (!user) { setLoading(false); return }
    let cancelled = false
    // The key carries the account too: another account on the same trade is a first read, not a refresh.
    const shownKey = `${id}:${user?.id ?? ''}`
    const refresh = shownIdRef.current === shownKey
    if (!refresh) setLoading(true)
    setLoadError(null)
    setPending({ status: 'none' })
    // Another trade's escrow must never show on this one (in-app navigation reuses this page).
    if (!refresh) { setEscrow(null); lastEscrowStatusRef.current = undefined }
    if (!refresh) { setMessages([]); setHistoryRead(false) } // nor another trade's (or account's) conversation
    ;(async () => {
      let t: SdkTrade
      try {
        t = await sailsClient.openp2p.getTrade(id)
      } catch (err) {
        // A missing trade and a failed request are different situations; only the first is "não encontrado".
        if (!cancelled) setLoadError(err instanceof SailsNotFoundError ? 'notFound' : 'failed')
        return
      }
      if (cancelled) return
      setTrade(t)
      shownIdRef.current = shownKey

      const [b, s] = await Promise.all([
        fetchParticipantUser(t.buyerId),
        fetchParticipantUser(t.sellerId),
      ])
      if (cancelled) return
      setBuyer(b)
      setSeller(s)

      if (t.escrowId) {
        const e = await sailsClient.settlement.get(t.escrowId)
        // Client-held-keys write path (MULTISIG/LIGHTNING_HODL only, see
        // useEscrowKey's own header comment) — submitting is idempotent
        // and requires an authenticated session, so only attempted for a
        // logged-in counterparty, not every visitor who opens this page.
        if (user && (user.id === t.buyerId || user.id === t.sellerId)) {
          // These take the key only together with the signed payout destination (PayoutRecordCard), never on load.
          if (!(e.type === 'MULTISIG' && e.payoutRecordsRequired)) await submitEscrowKeyIfNeeded(e.type, e.id).catch(ignoreExceptWrongPassphrase)
          // CTO 437 step 4 — never sign on page load. Only READ the
          // pending round; signing needs the user's explicit review in
          // SigningRequestCard + ConfirmActionDialog.
          const ps = await readPending(e)
          if (!cancelled) setPending(ps)
        }
        if (!cancelled) setEscrow(e)
      }

      if (cancelled) return // a newer load of this page has its own chat: an older one may not close it nor take over its retry
      if (user) {
        // b/s (just-fetched) rather than the `buyer`/`seller` state, which
        // hasn't re-rendered yet at this point in the same async run.
        const counterpartyPublicKeyHex = user.id === t.buyerId ? s.publicKey : user.id === t.sellerId ? b.publicKey : undefined
        const counterpartyId = user.id === t.buyerId ? t.sellerId : t.buyerId
        // Only the chat (history + live channel): a retry from the commitment step runs this again without reading the trade, the parties, their reputation or the escrow.
        const closeChannel = () => { channelRef.current?.close(); channelRef.current = null }
        const startChat = async () => {
        closeChannel()
        setCounterpartyOnline(null) // unknown again on every new trade/channel

        // getMessages() returns PaginatedMessages now (chat pagination,
        // landed concurrently on the backend/SDK side) — was a bare
        // Message[] when this call was first written. 100 is the real
        // route's own max (chat.routes.ts), requested explicitly rather
        // than falling back to its default 50 for a trade's full history.
        const history = await sailsClient.openp2p.getMessages(t.id, { limit: 100 }).catch(() => null)
        if (cancelled) return // the page moved on while the history was read: a channel opened now would never be closed
        // A failed read keeps the conversation of this trade on screen (another trade or account was already cleared above).
        if (!cancelled && history) { setMessages(history.items.map((m) => toUiMessage(m, b, s, keypair, counterpartyPublicKeyHex))); setHistoryRead(true) }

        // Real WS chat (RFC-004/API_REFERENCE.md §5) — live NEW_MESSAGE
        // frames appended as they arrive, same channel used to send.
        closeChannel() // a retry may have opened one while this history was read: only one stays open
        const channel = sailsClient.openp2p.chat(t.id)
        channel.onMessage((m) => setMessages((prev) => [...prev, toUiMessageFromEvent(m, b, s, keypair, counterpartyPublicKeyHex)]))
        // Live sync (Lote B): a status frame only triggers a read-only refetch
        // of the trade, its escrow and the pending round; the frame payload
        // itself is never trusted as state.
        const refetch = async () => {
          const fresh = await sailsClient.openp2p.getTrade(t.id).catch(() => null)
          if (cancelled || !fresh) return
          setTrade(fresh)
          if (!fresh.escrowId) return
          const e = await sailsClient.settlement.get(fresh.escrowId).catch(() => null)
          if (cancelled || !e) return
          setEscrow(e)
          if (user.id === fresh.buyerId || user.id === fresh.sellerId) {
            const ps = await readPending(e)
            if (!cancelled && ps.status !== 'error') setPending(ps)
          }
        }
        // Real presence — USER_ONLINE/USER_OFFLINE for the counterparty.
        channel.onEvent((frame) => {
          if (frame.type === 'TRADE_STATUS_UPDATE' || frame.type === 'ESCROW_STATUS_UPDATE') {
            void refetch()
            return
          }
          if (frame.type !== 'USER_ONLINE' && frame.type !== 'USER_OFFLINE') return
          const payload = frame.payload as { participantId?: string }
          if (payload.participantId !== counterpartyId) return
          setCounterpartyOnline(frame.type === 'USER_ONLINE')
        })
        setChatState('connecting')
        channelRef.current = channel
        // Only the channel in use speaks for the chat: the late close of the one it replaced says nothing about it.
        channel.onConnectionStateChange((st) => { if (channelRef.current === channel) setChatState(st === 'open' ? 'open' : st === 'closed' ? 'failed' : 'connecting') })
        }
        retryChatRef.current = startChat
        await startChat()
      }
    })()
      .catch(() => { if (!cancelled) setLoadError('failed') })
      .finally(() => { if (!cancelled) setLoading(false) })

    return () => {
      cancelled = true
      channelRef.current?.close()
      channelRef.current = null
      retryChatRef.current = null
    }
  }, [id, user, keypair, reloadKey])

  // Creating the escrow sends no live frame, so the buyer's open page asks until it appears.
  const waitingForEscrow = !!trade && !escrow && awaitsEscrow(trade, user?.id)
  useEffect(() => {
    if (!waitingForEscrow || !trade) return
    const timer = setInterval(async () => {
      const fresh = await sailsClient.openp2p.getTrade(trade.id).catch(() => null)
      if (fresh?.escrowId) setReloadKey((n) => n + 1)
    }, 15_000)
    return () => clearInterval(timer)
  }, [waitingForEscrow, trade?.id])

  useEffect(() => {
    if (loading) return
    const cur = escrow?.status ?? null
    const prev = lastEscrowStatusRef.current
    lastEscrowStatusRef.current = cur
    if (prev === undefined || prev === cur || !cur) return
    setMessages((m) => [...m, {
      id: `system-${cur}-${Date.now()}`, senderId: null, sender: null, type: 'SYSTEM',
      content: systemText(cur as EscrowStatus) ?? cur, createdAt: new Date().toISOString(),
    }])
  }, [escrow?.status, loading])

  const isBuyer = !!user && !!trade && user.id === trade.buyerId
  const isSeller = !!user && !!trade && user.id === trade.sellerId
  // Only valid once buyer/seller state has settled from the fetch effect
  // above — fine here, since handleSend can't fire before this page has
  // finished loading and rendered a real chat compose box.
  const counterpartyPublicKeyHex = isBuyer ? seller?.publicKey : isSeller ? buyer?.publicKey : undefined
  const counterpartyName = isBuyer ? seller?.displayName : isSeller ? buyer?.displayName : undefined

  const pendingTx = pending.status === 'ready' ? pending.tx : null
  // MULTISIG: verified against the trade terms before any sign button is
  // shown. Other client-signing types have no verification -> never signable here.
  const viewerRole = isBuyer ? 'buyer' : isSeller ? 'seller' : 'other'
  const payoutPending = payoutRecordPending(escrow, viewerRole)
  const detailsOutdated = useTradeLockSync({ trade, escrow, userId: user?.id, waiting: !!payoutPending, setTrade, setEscrow })
  const verification = useMemo<SigningVerification>(() => {
    if (!pendingTx || !escrow || escrow.type !== 'MULTISIG') return { status: 'unsupported' }
    try {
      const checked = checkMultisigPending(escrow, pendingTx)
      if (checked.status !== 'verified') return checked
      // B2 on top of the SDK check: a verified round still refuses if it pays the viewer somewhere else.
      assertOwnDestination(pendingTx, signingViewer(escrow, viewerRole, payoutAddress === null ? null : payoutAddress?.address))
      return checked
    } catch (err) {
      if (err instanceof MultisigSigningIntentError) return { status: 'cannotVerify', reason: err.userMessage }
      return { status: 'cannotVerify', reason: t('trade.sign.cannotRead') }
    }
  }, [escrow, pendingTx, viewerRole, payoutAddress])
  const signingView = useMemo(() => pendingTx && trade && escrow ? deriveSigningRequest({
    pending: pendingTx,
    viewerId: user?.id,
    verification,
    // The viewer keeps their role: "Você (vendedor)".
    signerLabel: (pid) => pid === user?.id ? t(isBuyer ? 'trade.parties.youBuyer' : isSeller ? 'trade.parties.youSeller' : 'trade.parties.you') : pid === trade.buyerId ? t('escrow.actor.buyer') : pid === trade.sellerId ? t('escrow.actor.seller') : unknownSignerLabel(),
    disputed: escrow.status === 'DISPUTED',
    // Mirrors cancelPendingTransaction's server preconditions (seller, MULTISIG, non-disputed, non-terminal).
    canCancel: isSeller && escrow.type === 'MULTISIG' && escrow.status !== 'DISPUTED' && !TERMINAL_ESCROW_STATUSES.has(escrow.status),
    protocolFeeAddress: escrow.snapshotFeeCollectionAddress,
  }) : null, [pendingTx, trade, escrow, user, isSeller, verification])

  const refreshPending = async (e: SdkEscrow) => {
    const next = await readPending(e)
    setPending(next)
    return next
  }

  // Light poll so a counterparty sees a new or updated round without reloading:
  // only for trade parties of client-signing escrows, while a round exists or
  // one can start (PAYMENT_PENDING), and only while the tab is visible.
  const pollEnabled = !!escrow && (isBuyer || isSeller) && CLIENT_SIGNING_ESCROW_TYPES.has(escrow.type)
    && (pending.status === 'ready' || escrow.status === 'PAYMENT_PENDING')
  useEffect(() => {
    if (!pollEnabled || !escrow || acting || roundDialog) return // paused while a confirmation dialog is open
    let cancelled = false
    const hadRound = pending.status === 'ready'
    const timer = setInterval(async () => {
      if (document.visibilityState !== 'visible') return
      const next = await readPending(escrow)
      if (cancelled || next.status === 'error') return // a failed background read keeps the last state; "Atualizar" reports errors
      setPending(next)
      if (hadRound && next.status === 'none') {
        const e = await sailsClient.settlement.get(escrow.id).catch(() => null)
        if (!cancelled && e) setEscrow(e)
      }
    }, PENDING_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [pollEnabled, escrow, acting, pending.status, roundDialog])

  // A refresh replaced the round under an open dialog: close it rather than confirm a different round.
  useEffect(() => {
    if (!roundDialog || acting || !roundSnapshotChanged(roundDialog.round, pendingTx)) return
    setRoundDialog(null)
    toast.error(t('trade.toast.stateChanged'))
  }, [roundDialog, acting, pendingTx])

  const openRoundDialog = (kind: RoundDialog['kind']) => {
    if (!pendingTx || !signingView || !escrow) return
    const progress = { label: t('trade.confirm.signatures'), value: signingView.progress.text }
    const status = { label: t('trade.confirm.currentState'), value: ESCROW_STATE_LABEL[escrow.status as EscrowStatus] ?? escrow.status }
    setRoundDialog({
      kind,
      round: { id: pendingTx.id, unsignedPsbtBase64: pendingTx.unsignedPsbtBase64 },
      escrowStatus: escrow.status,
      summary: kind === 'sign'
        ? [
            { label: t('trade.confirm.action'), value: signingActionLabel(pendingTx.kind) },
            // Full money flow from the verified transaction: each output and the network fee (labels are unique).
            ...(signingView.check?.items ?? []).map((it) => ({ label: it.label, value: it.value })),
            { label: t('trade.confirm.check'), value: signingView.check?.title ?? '' },
            progress,
            status,
          ]
        : [{ label: t('trade.confirm.round'), value: signingActionLabel(pendingTx.kind) }, progress, status],
    })
  }

  // M8-R2 — only the buyer sees/manages this (they're the beneficiary of a
  // release); the seller's is read too, because a refund pays it and the
  // seller signs a refund only against it (STG-001-C B2). Re-checked
  // whenever the trade's asset or the logged-in user changes. A 404 (no
  // PayoutAddress registered for this participant/asset yet) is the normal,
  // expected "not registered" state, not an error to surface. Any other
  // failure leaves it unknown and is reported with a retry.
  useEffect(() => {
    if (!(isBuyer || isSeller) || !user || !trade) return
    let cancelled = false
    setPayoutCheckFailed(false)
    sailsClient.settlement.getPayoutAddress(user.id, trade.asset)
      .then((view) => { if (!cancelled) setPayoutAddress({ address: view.address }) })
      .catch((err) => {
        if (cancelled) return
        if (err instanceof SailsNotFoundError) {
          setPayoutAddress(null)
        } else {
          setPayoutAddress(undefined)
          setPayoutCheckFailed(true)
        }
      })
    return () => { cancelled = true }
  }, [isBuyer, isSeller, user, trade?.id, trade?.asset, payoutCheckRun])

  const handleSetPayoutAddress = async () => {
    if (!trade || !payoutAddressInput.trim()) return
    setSavingPayoutAddress(true)
    try {
      const record = await sailsClient.settlement.setPayoutAddress({ asset: trade.asset, address: payoutAddressInput.trim() })
      setPayoutAddress({ address: record.address })
      setPayoutAddressInput('')
      toast.success(t('trade.payout.saved'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('trade.payout.saveFailed'))
    } finally {
      setSavingPayoutAddress(false)
    }
  }

  const withGuard = async (fn: () => Promise<void>) => {
    setActing(true)
    try {
      await runTradeAction({
        stillShown: () => shown.current,
        action: fn,
        setError: setActionError,
        notify: (m) => toast.error(m),
        messageFor: (err) => lockRefusalMessage(err) ?? errorMessage(err, t('trade.toast.actionFailed'), gen2SpendSeen),
      })
    } finally {
      setActing(false)
    }
  }

  const handleRecordPayout = (address: string) => escrow && viewerRole !== 'other' && withGuard(async () => {
    await recordPayoutDestination(escrow, viewerRole, address)
    setEscrow(await sailsClient.settlement.get(escrow.id))
    toast.success(t('trade.payoutRecord.done'))
  })

  const handleCreateEscrow = () => trade && withGuard(async () => {
    const e = await sailsClient.settlement.create({ tradeId: trade.id, lockedAmount: trade.amount, asset: trade.asset, ...(escrowTypeToCreate(GEN2_RAIL) ? { type: escrowTypeToCreate(GEN2_RAIL) } : {}) })
    // The create answer lacks the commitment pair the signed destination binds to: read the escrow back.
    setEscrow(await sailsClient.settlement.get(e.id).catch(() => e))
    toast.success(t('trade.toast.escrowCreated'))
    setFocusStep(true)
  })

  const handleLockFunds = () => escrow && withGuard(async () => {
    const e = await sailsClient.settlement.lock(escrow.id)
    setEscrow(e)
    toast.info(t('trade.toast.escrowLocked'), { icon: <Lock aria-hidden="true" className="size-icon shrink-0 text-brand-inverse-info" /> })
  })

  // Before any escrow only (canCancelTrade); the returned trade carries CANCELLED, so the page shows its cancelled state.
  const handleCancelTrade = () => trade && withGuard(async () => {
    const updated = await sailsClient.openp2p.updateTradeStatus(trade.id, 'CANCELLED')
    setTrade((prev) => ({ ...prev, ...updated }))
  })

  const handleMarkPaymentSent = () => escrow && withGuard(async () => {
    // The confirmation may be stale: mark only if the escrow still records the funds as locked and this viewer is the buyer.
    const fresh = await sailsClient.settlement.get(escrow.id)
    if (fresh.status !== 'FUNDS_LOCKED' || !user || user.id !== trade?.buyerId) {
      setEscrow(fresh)
      toast.error(t('trade.toast.stateChanged'))
      return
    }
    const e = await sailsClient.settlement.markPaymentSent(escrow.id)
    setEscrow(e)
    toast.info(t('trade.toast.paymentMarkedSent'), { icon: <Banknote aria-hidden="true" className="size-icon shrink-0 text-brand-inverse-info" /> })
  })

  // Explicit, user-confirmed signing (MULTISIG only). Re-reads the round
  // and the escrow first; aborts if anything changed since the review.
  const handleSignPending = (snap: RoundDialog) => escrow && user && withGuard(async () => {
    if (!encryptionKey) {
      toast.error(t('trade.sign.keyLocked'))
      return
    }
    // B2: the payout address is re-read too; null = none registered, undefined = could not be read (both refuse).
    const freshPayout = trade
      ? sailsClient.settlement.getPayoutAddress(user.id, trade.asset).then((v) => v.address, (err) => (err instanceof SailsNotFoundError ? null : undefined))
      : Promise.resolve(undefined)
    const [freshEscrow, fresh, ownPayoutAddress] = await Promise.all([sailsClient.settlement.get(escrow.id), readPending(escrow), freshPayout])
    const freshTx = fresh.status === 'ready' ? fresh.tx : null
    // Compared against the round the user reviewed (the snapshot), never the live state.
    const changed = !freshTx || roundSnapshotChanged(snap.round, freshTx) || freshEscrow.status !== snap.escrowStatus
      || !freshTx.requiredSigners.includes(user.id)
      || (freshTx.signedBy ?? []).some((x) => x.participantId === user.id)
    if (changed || !freshTx) {
      setRoundDialog(null)
      setEscrow(freshEscrow)
      setPending(fresh)
      toast.error(t('trade.toast.stateChanged'))
      return
    }
    let signedOk = false
    try {
      await signVerifiedMultisigPending(freshEscrow, freshTx, signingViewer(freshEscrow, viewerRole, ownPayoutAddress))
      signedOk = true
    } catch (err) {
      toast.error(signingErrorMessage(err))
    }
    setRoundDialog(null) // before the refresh: the round may legitimately change now
    const e = await sailsClient.settlement.get(escrow.id).catch(() => freshEscrow)
    setEscrow(e)
    await refreshPending(e)
    if (signedOk) toast.success(t('trade.toast.signatureRecorded'))
  })

  const handleRefreshSigning = () => escrow && withGuard(async () => {
    const e = await sailsClient.settlement.get(escrow.id)
    setEscrow(e)
    const next = await refreshPending(e)
    if (next.status === 'error') toast.error(t('trade.sign.pendingReadFailed'))
  })

  // Seller-only: retire a round this interface cannot sign (cancelPendingTransaction).
  // Re-reads first; aborts if the round or the escrow changed since it was shown.
  const handleCancelRound = (snap: RoundDialog) => escrow && user && withGuard(async () => {
    const [freshEscrow, fresh] = await Promise.all([sailsClient.settlement.get(escrow.id), readPending(escrow)])
    const freshTx = fresh.status === 'ready' ? fresh.tx : null
    const signedCount = freshTx ? freshTx.requiredSigners.filter((id) => (freshTx.signedBy ?? []).some((x) => x.participantId === id)).length : 0
    if (!freshTx || roundSnapshotChanged(snap.round, freshTx) || freshEscrow.status !== snap.escrowStatus || freshEscrow.status === 'DISPUTED'
      || TERMINAL_ESCROW_STATUSES.has(freshEscrow.status) || signedCount >= freshTx.requiredSigners.length || user.id !== trade?.sellerId) {
      setRoundDialog(null)
      setEscrow(freshEscrow)
      setPending(fresh)
      toast.error(t('trade.toast.stateChanged'))
      return
    }
    const result = await sailsClient.settlement.cancelPendingTransaction(escrow.id, freshTx.id)
    setRoundDialog(null)
    const e = await sailsClient.settlement.get(escrow.id).catch(() => freshEscrow)
    setEscrow(e)
    await refreshPending(e)
    toast.info(t(result.outcome === 'CANCELLED' ? 'trade.toast.roundCancelled' : 'trade.toast.roundGone'))
  })

  const handleReleaseFunds = () => escrow && trade && withGuard(async () => {
    // The confirmation dialog may be stale: re-read the escrow and release
    // only if it is still PAYMENT_PENDING and this viewer is still the seller.
    const fresh = await sailsClient.settlement.get(escrow.id)
    if (fresh.status !== 'PAYMENT_PENDING' || !user || user.id !== trade?.sellerId) {
      setEscrow(fresh)
      toast.error(t('trade.toast.stateChanged'))
      return
    }
    // MULTISIG, LIGHTNING_HODL and SAFE_GUARD_EVM release through a client-
    // signed round (initiateRelease(), never the plain release() below).
    // CTO 437 step 4: this page never signs on its own — each required
    // signer reviews and signs from SigningRequestCard. Only MULTISIG has a
    // verify-then-sign path, so a round is never started for LIGHTNING_HODL /
    // SAFE_GUARD_EVM: it could not be signed here and would block retries.
    if (UNSIGNABLE_ESCROW_TYPES.has(escrow.type)) {
      toast.error(t('trade.toast.releaseUnavailable'))
      return
    }
    if (escrow.type === 'MULTISIG') {
      // No toAddress passed — the server resolves the buyer's own
      // registered PayoutAddress (M8-R2, see this file's own header
      // comment above). If the buyer hasn't registered one yet, this
      // throws a clear error caught by withGuard() below, surfaced as a
      // toast — never a silent/guessed destination.
      await sailsClient.settlement.initiateRelease(escrow.id)
      // No signing here: the round is only read; the seller reviews and
      // signs it from SigningRequestCard.
      const e = await sailsClient.settlement.get(escrow.id)
      setEscrow(e)
      const next = await refreshPending(e)
      // Reports the escrow status the server returned, not on-chain finality
      // (no broadcast/confirmation state is exposed to this UI yet).
      const missing = next.status === 'ready' ? next.tx.requiredSigners.filter((id) => !(next.tx.signedBy ?? []).some((x) => x.participantId === id)) : []
      toast.info(
        t(e.status === 'COMPLETED' ? 'trade.toast.escrowCompleted'
          : missing.includes(user.id) ? 'trade.toast.releaseStartedSign'
          : missing.length === 1 && missing[0] === trade?.buyerId ? 'trade.toast.releaseStartedBuyer'
          : 'trade.toast.releaseStartedSignatures')
      )
      return
    }
    const e = await sailsClient.settlement.release(escrow.id)
    setEscrow(e)
    // Like the buyer's frame refetch: the trade record carries COMPLETED, so the rating card shows on this page.
    const freshTrade = await sailsClient.openp2p.getTrade(trade.id).catch(() => null)
    if (freshTrade) setTrade(freshTrade)
    toast.info(t(e.status === 'COMPLETED' ? 'trade.toast.escrowCompleted' : 'trade.toast.releaseRequested'))
  })

  // "Cancelar e devolver" (MULTISIG, seller, funds locked): only starts the refund round; this page never signs it.
  const handleStartRefund = () => escrow && trade && withGuard(async () => {
    const fresh = await sailsClient.settlement.get(escrow.id)
    if (fresh.status !== 'FUNDS_LOCKED' || !user || user.id !== trade.sellerId) {
      setEscrow(fresh)
      toast.error(t('trade.toast.stateChanged'))
      return
    }
    await sailsClient.settlement.initiateRefund(escrow.id)
    const e = await sailsClient.settlement.get(escrow.id)
    setEscrow(e)
    await refreshPending(e)
    toast.info(t('trade.toast.refundStarted'))
  })

  // Cancel returns focus to the "Abrir disputa" trigger (re-mounted with the action card).
  const cancelDisputeForm = () => {
    restoreDisputeFocusRef.current = true
    setShowDisputeForm(false)
  }
  useEffect(() => {
    if (showDisputeForm || !restoreDisputeFocusRef.current) return
    restoreDisputeFocusRef.current = false
    disputeTriggerRef.current?.focus()
  }, [showDisputeForm])

  const handleOpenDispute = () => escrow && withGuard(async () => {
    if (!disputeReason.trim()) {
      toast.error(t('trade.disputeForm.describeReason'))
      return
    }
    await sailsClient.settlement.dispute(escrow.id, disputeReason.trim())
    const refreshed = await sailsClient.settlement.get(escrow.id)
    setEscrow(refreshed)
    toast.error(t('trade.toast.disputeOpened'))
    setShowDisputeForm(false)
    // Only when the read-back carries the dispute: otherwise the panel never mounts and the mark would wait for a later one.
    setFocusDispute(!!refreshed.disputes?.length)
    setDisputeReason('')
  })

  const handleExpiryRecovery = () => escrow && withGuard(async () => {
    await sailsClient.settlement.initiateExpiryRecovery(escrow.id)
    setEscrow(await sailsClient.settlement.get(escrow.id))
    toast.success(t('trade.toast.disputeOpened'))
  })

  // dispute.service.ts's submitEvidence()/contestAutoResolution()/appeal()
  // each return the updated Dispute row directly — patched into
  // escrow.disputes in place rather than a full settlement.get() refetch,
  // since escrow.status itself doesn't change from any of these three calls.
  const patchDispute = (updated: Dispute) => {
    setEscrow((prev) => (prev ? { ...prev, disputes: [updated] } : prev))
  }

  const handleSubmitEvidence = () => dispute && withGuard(async () => {
    if (!evidenceNote.trim()) {
      toast.error(t('trade.toast.evidenceEmpty'))
      return
    }
    const updated = await sailsClient.settlement.submitDisputeEvidence(
      dispute.id, { type: 'text', note: evidenceNote.trim() }, evidenceIdempotencyKeyRef.current
    )
    evidenceIdempotencyKeyRef.current = crypto.randomUUID() // this attempt is now settled — a new key for the next one
    patchDispute(updated)
    setEvidenceNote('')
    toast.success(t('trade.toast.evidenceSent'))
  })

  // Re-reads the dispute before a confirmed step: proceeds only if it is still the one the user reviewed, in the expected status.
  const freshDisputeStill = async (expected: Dispute['status']) => {
    if (!escrow || !dispute) return false
    const fresh = await sailsClient.settlement.get(escrow.id)
    const d = fresh.disputes?.[0]
    if (d && d.id === dispute.id && d.status === expected && d.appealRound === dispute.appealRound) return true
    setEscrow(fresh)
    toast.error(t('trade.toast.stateChanged'))
    return false
  }

  // C12: a refused or unconfirmed contest never retries by itself. Every failure re-reads the dispute and shows
  // the new state; a network failure is "we do not know", and no new send is possible until the re-read ends.
  const refreshDispute = async (block: DisputeNotice['block'], kind: DisputeNotice['kind']) => {
    if (!escrow) return
    setDisputeNotice({ block, kind, refreshing: true })
    try {
      setEscrow(await sailsClient.settlement.get(escrow.id))
      setAppealViewKey((k) => k + 1)
      setDisputeNotice({ block, kind, refreshing: false })
    } catch {
      setDisputeNotice({ block, kind: 'refreshFailed', refreshing: false, cause: kind === 'refreshFailed' ? undefined : kind })
    }
  }

  const runDisputeAction = async (block: DisputeNotice['block'], expected: Dispute['status'], send: () => Promise<Dispute>, done: () => void) => {
    if (!dispute) return
    setActing(true)
    setDisputeNotice(null)
    try {
      // Nothing is sent yet: a failed pre-read is a plain failure, not an unknown outcome.
      let still: boolean
      try { still = await freshDisputeStill(expected) } catch { toast.error(t('trade.toast.actionFailed')); return }
      if (!still) return
      try {
        patchDispute(await send())
        setAppealViewKey((k) => k + 1)
        done()
      } catch (err) {
        await refreshDispute(block, submitFailure(err))
      }
    } finally {
      setActing(false)
    }
  }

  const handleContestAutoResolution = () => dispute && runDisputeAction('contest', 'AUTO_PROPOSED',
    () => sailsClient.settlement.contestAutoResolution(dispute.id),
    () => toast(t('trade.toast.contested')))

  // appealFeeRequired is never printed: it is recorded, never collected (PRINCIPAL-C12 G3), and has no unit.
  const handleAppeal = () => dispute && runDisputeAction('appeal', 'RESOLVED',
    async () => (await sailsClient.settlement.appealDispute(dispute.id)).dispute,
    () => toast.success(t('trade.toast.appealed')))

  // Returns true only if the frame was handed to an open socket; the box keeps the text otherwise.
  const handleSend = (content: string): boolean => {
    if (chatState !== 'open' || !channelRef.current) return false
    const mode = chatSendMode(encryptionEnabled, !!keypair && !!counterpartyPublicKeyHex)
    // Encryption is on but the other party's key is gone: nothing is sent (never plaintext under an "encrypted" header), the draft stays.
    if (mode === 'blocked') {
      toast.error(t('trade.chat.keyMissing'))
      return false
    }
    try {
      if (mode === 'encrypted' && keypair && counterpartyPublicKeyHex) {
        const encrypted = encryptChatMessage(content, counterpartyPublicKeyHex, keypair)
        channelRef.current.send({ content: JSON.stringify(encrypted), msgType: 'ENCRYPTED_TEXT' })
      } else {
        channelRef.current.send({ content, msgType: 'TEXT' })
      }
    } catch {
      setChatState('failed')
      return false
    }
    // Risk detection always runs on the plaintext the user actually typed —
    // unaffected by whether the outgoing wire content ends up encrypted.
    // Mocked reflection of RFC-017's SocialEngineeringAgent — see
    // lib/socialEngineering.ts's own comment for what's real vs simulated.
    // Client-local only, never sent over the real chat channel.
    const warning = detectRiskLocally(content)
    if (warning) {
      setTimeout(() => {
        setMessages((m) => [
          ...m,
          {
            id: `risk-${Date.now()}`, senderId: null, sender: null,
            content: warning.reasoning, type: 'RISK_WARNING', riskPattern: warning.pattern,
            createdAt: new Date().toISOString(),
          },
        ])
      }, 600)
    }
    return true
  }

  if (loading) {
    return <StateBlock kind="loading" title={t('trade.page.loading')} />
  }

  // Real gap found live (2026-08-15): getTrade() requires an authenticated
  // session server-side (a trade's details are private to its two
  // parties), so a session lost to a reload (AuthContext.tsx's own "no
  // silent re-authenticate-on-mount" since 2026-08-11) always fails this
  // fetch — `trade` never sets, and the `!trade` branch below used to
  // catch this too, showing the misleading "Trade não encontrado" (this
  // trade may well exist; the visitor just isn't authenticated to see it)
  // with no way to actually reconnect. Checked before that branch so the
  // real cause gets the real fix: OfferDetail.tsx's handleStartTrade()
  // already has this exact affordance (redirect to /login carrying a
  // return path in location.state; Login.tsx's own handleConnect() reads
  // it back) — this mirrors that same established pattern.
  if (!user) {
    return (
      <StateBlock
        kind="signedOut"
        title={t('trade.page.signedOutTitle')}
        description={t('trade.page.signedOutDescription')}
        action={<Button variant="secondary" onClick={() => navigate('/login', { state: { from: location.pathname } })} className="min-h-10 touch:min-h-11 px-4">{t('trade.page.connect')}</Button>}
      />
    )
  }

  if (loadError === 'failed') {
    return (
      <StateBlock
        kind="error"
        title={t('trade.page.loadFailed')}
        description={t('trade.page.loadFailedDescription')}
        action={<Button variant="outline" onClick={() => setReloadKey((k) => k + 1)} className="min-h-9 touch:min-h-11 px-4">{t('trade.page.retry')}</Button>}
      />
    )
  }

  if (!trade || !buyer || !seller) {
    return (
      <StateBlock
        kind="empty"
        title={t('trade.page.notFound')}
        action={<Link to="/" className={cn(buttonVariants({ className: 'min-h-10 touch:min-h-11 px-4' }))}>{t('trade.page.backToMarket')}</Link>}
      />
    )
  }

  const escrowStatus: EscrowStatus = (escrow?.status as EscrowStatus) ?? 'CREATED'
  // Escrow.disputes (2026-08-03, see that field's own doc comment) — at
  // most one entry in practice (Dispute.@@unique([tradeId])), but a real
  // Prisma include shape, so this stays an array server-side.
  const dispute = escrow?.disputes?.[0] ?? null

  // Signed-record escrows ignore the registered payout address (the node pays the signed destination); before the
  // escrow exists, a BTC trade in the commitment flow will get one of those.
  const signedRecords = escrow ? escrow.type === 'MULTISIG' && !!escrow.payoutRecordsRequired : canSignCommitment() && !isDemoMode() && trade.asset === 'BTC'
  // One derivation for the rail (stages, status line, bastão), the action card and the payment gating.
  const state = deriveTradeState({
    tradeStatus: trade.status,
    escrowStatus: (escrow?.status as EscrowStatus | undefined) ?? null,
    escrowExpiresAt: escrow?.expiresAt ?? null,
    signingRoundKind: !pendingTx ? null : ROUND_KINDS.has(pendingTx.kind) ? pendingTx.kind : 'unknown',
    isBuyer,
    isSeller,
    releaseUnavailable: !!escrow && UNSIGNABLE_ESCROW_TYPES.has(escrow.type),
    releaseInPanel: escrow?.type === 'MULTISIG_TAPROOT',
    releaseSent: gen2ReleaseSent,
    refundRecorded: gen2RefundRecorded,
    mySignTurn: gen2MySignTurn,
    gen2Actors,
    payGate: escrow?.type === 'MULTISIG_TAPROOT' && isBuyer ? gen2PayGate : undefined,
    // Only the backend's permission (C12 view); without the view nothing is offered.
    appealAvailable: (() => { const a = dispute ? deriveAppealBlock(dispute, appealView, Date.now()) : null; return a?.kind === 'open' && a.canAppeal })(),
    payoutAddressMissing: payoutAddress === null,
    payoutAddressCheckFailed: payoutCheckFailed,
    signedRecords,
    createdAt: trade.createdAt,
    escrowCreatedAt: escrow?.createdAt,
    lockedAt: escrow?.lockedAt,
    // The trade is not refetched after the viewer's own release; the escrow carries releasedAt.
    completedAt: trade.completedAt ?? escrow?.releasedAt,
    cancelledAt: trade.cancelledAt,
    // Rail: stages and the bastão from the same records.
    buyerId: trade.buyerId,
    sellerId: trade.sellerId,
    escrowId: escrow?.id ?? null,
    escrowType: escrow?.type ?? null,
    txLockId: escrow?.txLockId ?? null,
    txLockVout: escrow?.txLockVout ?? null,
    txReleaseId: escrow?.txReleaseId ?? null,
    round: pendingTx,
    // This interface cannot sign the round for anyone: not verified (MULTISIG_SIGNING_HOLD, mismatch, unsupported type) or disputed.
    signingUnavailable: !!pendingTx && (verification.status !== 'verified' || escrow?.status === 'DISPUTED' || signingView?.state === 'blocked'),
    dispute: dispute ? { status: dispute.status, arbiterId: dispute.arbiterId, autoResolutionDeadline: dispute.autoResolutionDeadline } : null,
  })

  const short = ASSET_SHORT_LABELS[trade.asset]
  // Demo: the method picked before the trade (demoHooks); real trades carry only the offer's one method.
  const tradeMethod = demoTradePaymentMethodOf(trade) ?? trade.offer?.paymentMethod
  const methodLabel = tradeMethod ? PAYMENT_METHOD_LABELS[tradeMethod] : null
  const fallbackName = t('trade.header.counterpartyFallback')
  const title = isBuyer ? t('trade.header.buying', { amount: qty(trade.amount), asset: short, name: seller.displayName ?? fallbackName })
    : isSeller ? t('trade.header.selling', { amount: qty(trade.amount), asset: short, name: buyer.displayName ?? fallbackName })
    : t('trade.header.observer', { amount: qty(trade.amount), asset: short })
  const totalLabel = formatUsdExact(trade.totalUsd)
  const totalSub = `${t('trade.amounts.tradeValueUsd')}${methodLabel ? ` · ${methodLabel}` : ''}`
  const partyLabel = (pid: string) => t(pid === user.id ? 'trade.parties.youAfterPreposition' : pid === trade.buyerId ? 'trade.parties.buyer' : pid === trade.sellerId ? 'trade.parties.seller'
    : pid === dispute?.arbiterId ? 'trade.parties.arbitrator' : 'trade.parties.unknown')

  // custodyModel is only on getEscrow() reads (absent after a create/lock response): no row then, never a guess.
  const custodyRow: SpecRow[] = escrow && escrow.custodyModel !== undefined
    ? [{ label: t('trade.record.custodyModel'), value: custodyModelLabel(escrow.custodyModel) }]
    : []
  // The protocol fee frozen on this escrow by the global fee policy (CTO 38), only when the backend gives a rate > 0.
  const feeRate = escrow ? protocolFeeRateLabel(escrow.snapshotProtocolFeeRate, getLocale()) : null
  const protocolFeeRow: SpecRow[] = escrow && feeRate ? [{
    label: t('trade.record.protocolFee'),
    value: <>{feeRate}<FaqLink slug="taxas" className="ml-0.5 align-middle" /></>,
  }] : []
  // Base fee · Merchant benefit · effective fee: gated. No backend field proves a benefit yet, so real mode never shows
  // it; the one marked demo trade shows the labels with "—" and the approval note (CTO 38 complement 1).
  const feeBreakdownRow: SpecRow[] = escrow && demoFeeBreakdownOf(escrow) ? [{
    label: t('trade.fee.breakdown'),
    value: (
      <FeeBreakdown
        items={(['trade.fee.base', 'trade.fee.merchantBenefit', 'trade.fee.effective'] as const).map((key) => ({ label: t(key), value: '—' }))}
        badge={<SimulatedBadge label={t('spaces.simulated')} />}
        note={t('trade.fee.pendingApproval')}
      />
    ),
  }] : []
  // Registro: the recorded details grouped by the stage that produced them (rail = index, Registro = full values).
  const registro: SpecGroup[] = [
    { title: t('trade.record.groupTrade'), rows: [
      { label: t('trade.record.tradeId'), value: trade.id, mono: true, copy: trade.id },
      { label: t('trade.record.openedAt'), value: formatDateTime(trade.createdAt) },
      { label: t('trade.record.asset'), value: ASSET_LABELS[trade.asset] },
      { label: t('trade.record.quantity'), value: `${qty(trade.amount)} ${short}` },
      { label: t('trade.record.unitPriceUsd'), value: formatUsdExact(trade.priceUsd) },
      { label: t('trade.record.tradeValueUsd'), value: totalLabel },
      { label: t('trade.record.paymentMethod'), value: methodLabel ?? t('trade.record.notInformed') },
    ] },
    { title: t('trade.record.groupEscrow'), rows: escrow ? [
      { label: t('trade.record.escrowId'), value: escrow.id, mono: true, copy: escrow.id },
      { label: t('trade.record.escrowType'), value: <>{ESCROW_TYPE_LABEL[escrow.type] ?? escrow.type}<FaqLink slug="escrow" className="ml-0.5 align-middle" /></> },
      ...custodyRow,
      ...protocolFeeRow,
      ...feeBreakdownRow,
      { label: t('trade.record.escrowState'), value: ESCROW_STATE_LABEL[escrowStatus] ?? escrow.status },
      ...(escrow.lockedAt ? [{ label: t('trade.record.lockedAt'), value: formatDateTime(escrow.lockedAt) }] : []),
      { label: t('trade.record.escrowUpdatedAt'), value: formatDateTime(escrow.updatedAt) },
    ] : [{ label: t('trade.record.escrow'), value: t('trade.record.escrowNotCreated') }] },
    { title: t('trade.record.groupDeposit'), rows: escrow ? deriveFundingRecordRows(escrow) : [] },
    { title: t('trade.record.groupSignatures'), rows: pendingTx && signingView ? [
      { label: t('trade.record.round'), value: signingActionLabel(pendingTx.kind) },
      ...signingView.signers.map((sg) => ({ label: sg.label, value: sg.at ? t('trade.record.signedAt', { date: formatDateTime(sg.at) }) : sg.statusText })),
    ] : [] },
    // Recorded by the server; no broadcast or confirmation state is exposed, so never "confirmada".
    { title: t('trade.record.groupTransaction'), rows: escrow?.txReleaseId ? [{ label: payoutTxLabel(), value: escrow.txReleaseId, mono: true, copy: escrow.txReleaseId }] : [] },
    { title: t('trade.record.groupClosing'), rows: [
      ...(trade.completedAt ? [{ label: t('trade.record.completedAt'), value: formatDateTime(trade.completedAt) }] : []),
      ...(trade.cancelledAt ? [{ label: t('trade.record.cancelledAt'), value: formatDateTime(trade.cancelledAt) }] : []),
    ] },
    { title: t('trade.record.groupPayout'), rows: isBuyer && payoutAddress && !signedRecords ? [{ label: t('trade.record.payoutAddress'), value: payoutAddress.address, mono: true, copy: payoutAddress.address }] : [] },
  ]

  const fundingView = escrow && trade?.status !== 'CANCELLED' ? deriveFundingInstruction({ escrow, isBuyer, isSeller, assetLabel: ASSET_SHORT_LABELS[escrow.asset] }) : null

  const payoutForm = (hasAddress: boolean) => (
    <PayoutAddressForm
      value={payoutAddressInput}
      onChange={setPayoutAddressInput}
      onSubmit={handleSetPayoutAddress}
      saving={savingPayoutAddress}
      hasAddress={hasAddress}
      assetLabel={ASSET_LABELS[trade.asset]}
    />
  )
  const priceItem = { label: t('trade.amounts.price'), value: `${formatUsdExact(trade.priceUsd)} / ${short}`, sub: t('trade.amounts.unitPrice') }
  const actionCardShown = !(escrowStatus === 'DISPUTED' && dispute) && !showDisputeForm
  // The external-signing panel is the same wherever it stands: with the action card, or (a loaded dispute / the dispute form) beside the dispute panel,
  // where the favoured party asks for and signs the spend the arbiter decided (the node says request-spend; the loser is never offered it).
  const gen2Panel = escrow && escrow.type === 'MULTISIG_TAPROOT' && viewerRole !== 'other' && trade ? (
    <Gen2EscrowPanel tradeId={trade.id} escrowId={escrow.id} role={isBuyer ? 'BUYER' : 'SELLER'} partiesPaid={escrow.status === 'COMPLETED'} payoutAddress={payoutAddress?.address} onReleaseSent={setGen2ReleaseSent} onSpendSeen={setGen2SpendSeen} onRefundRecorded={setGen2RefundRecorded} onMySignTurn={setGen2MySignTurn} onPayGate={setGen2PayGate} onActors={setGen2Actors} onTerminal={rereadEscrow} onMarkPaid={() => setConfirmStep('markPaid')} escrowStatus={escrow.status} paymentMethod={tradeMethod} canDispute={state.action.canDispute} decisionRuling={dispute && (dispute.status === 'ARBITRATED' || dispute.status === 'RESOLVED') ? dispute.ruling : null} />
  ) : null
  const commitmentPending = canSignCommitment() && !isDemoMode() && (isBuyer || isSeller) && !escrow && !trade.escrowId
    && trade.status !== 'CANCELLED' && trade.status !== 'COMPLETED' && committedTradeId !== trade.id
  const signedDestination = committed && keypair && counterpartyPublicKeyHex
    ? committedDestination(committed, readSigned(trade.tradeIntentId ?? ''), messages, trade.sellerId, keypair, counterpartyPublicKeyHex) : null
  // Finished (completed, cancelled, refunded or split): nothing left to pay, so no "Como pagar" or "Copiar dados".
  const finished = trade.status === 'COMPLETED' || trade.status === 'CANCELLED' || TERMINAL_ESCROW_STATUSES.has(escrowStatus)
  const usesSignedDestination = canSignCommitment() && !isDemoMode() && (committed?.state === 'COMMITTED' || escrow?.type === 'MULTISIG')
  const paymentInstructions = (isBuyer || isSeller) && trade.offer && !finished ? (
    // paymentMethod/paymentDetails come from the originating Offer
    // (getTrade() includes it so a buyer mid-trade can still see them).
    // They are the seller's receiving details only when the seller
    // published the offer; on a BUY offer they belong to the buyer.
    <PaymentInstructions
      embedded={actionCardShown && state.instructions === 'active'}
      onUnlock={keypair || isDemoMode() ? undefined : requestUnlock}
      viewer={isBuyer ? 'buyer' : 'seller'}
      bankMethod={isBankMethod(tradeMethod)}
      visibility={state.instructions}
      waitingForDestinations={state.instructions === 'hidden' && (gen2PayGate === 'mine' || gen2PayGate === 'other')}
      waitingForRefund={state.instructions === 'hidden' && gen2PayGate === 'refund'}
      choosingRefund={state.instructions === 'hidden' && gen2PayGate === 'choose'}
      payOnHold={state.instructions === 'hidden' && ['hold', 'blocked', 'unproven', 'refundSigned', 'signedByMe'].includes(gen2PayGate)}
      methodLabel={methodLabel ?? PAYMENT_METHOD_LABELS[trade.offer.paymentMethod]}
      loading={detailsOutdated && !usesSignedDestination}
      details={usesSignedDestination
        ? signedDestination && destinationLines(signedDestination).map((l) => `${l.label}: ${l.value}`).join('\n')
        : trade.offer.userId === trade.sellerId ? trade.offer.paymentDetails : null}
    />
  ) : null
  // While they are an instruction to act on, the payment details sit in the current stage, before its action.
  const paymentInCard = actionCardShown && state.instructions === 'active'

  // The bastão: who the current stage waits on, from the viewer's side.
  const viewerSide = isBuyer ? 'buyer' : isSeller ? 'seller' : null
  const baton = batonLabel(state.steps.find((s) => s.state === 'current'), viewerSide, { buyer: buyer.displayName, seller: seller.displayName })
  // The timelock sits with the stage it limits.
  // Gen-2: no escrow countdown or deadline text until the deadline design is decided; reaching expiresAt moves nothing.
  const countdown = escrow && escrow.type !== 'MULTISIG_TAPROOT' ? <EscrowCountdown expiresAt={escrow.expiresAt} timelockHours={escrow.timelockHours} status={escrowStatus} /> : null
  // The signing round is a sub-step of the current stage: rendered inside the stage card (or the dispute panel).
  const signing = (embedded: boolean) => !escrow ? null
    : pending.status === 'loading' ? <SigningRequestCard embedded={embedded} status="loading" label={t('trade.sign.loading')} />
    : pending.status === 'error' ? (
      <SigningRequestCard
        embedded={embedded}
        status="error"
        message={t('trade.sign.pendingReadFailed')}
        retryLabel={t('trade.page.retry')}
        onRetry={() => { setPending({ status: 'loading' }); void refreshPending(escrow) }}
      />
    )
    : signingView ? (
      <SigningRequestCard
        embedded={embedded}
        status="ready"
        view={signingView}
        acting={acting}
        onReview={() => openRoundDialog('sign')}
        onCancel={() => openRoundDialog('cancel')}
        onRefresh={handleRefreshSigning}
      />
    ) : null

  // A finished trade's party rates the other one; informational, never part of the reputation (RFC-007).
  const rateTarget = trade.status === 'COMPLETED' && (isBuyer || isSeller) ? (isBuyer ? seller : buyer) : null
  const rateCopy: RateCounterpartyCopy = {
    title: rateTarget?.displayName != null ? t('trade.rate.title', { name: rateTarget.displayName }) : t(isBuyer ? 'trade.rate.titleSeller' : 'trade.rate.titleBuyer'),
    description: t('trade.rate.description'),
    legend: t('trade.rate.legend'),
    starLabel: (n) => t('trade.rate.stars', { count: n }),
    valueText: (n) => (n ? t('trade.rate.valueOf5', { score: n }) : t('trade.rate.choose')),
    scoreError: t('trade.rate.scoreError'),
    commentLabel: t('trade.rate.commentLabel'),
    commentCounter: (n, max) => `${n}/${max}`,
    commentTooLong: (over, max) => t('trade.rate.commentTooLong', { count: over, max }),
    submitLabel: t('trade.rate.submit'),
  }
  const handleRate = async (input: RatingInput) => {
    if (!rateTarget) return
    setSubmittingRating(true)
    setRatingError(null)
    try {
      await sailsClient.reputation.rate({ tradeId: trade.id, ratedId: rateTarget.id, ...input })
      saveRated(sessionStore(), trade.id, 'rated')
      setRated('rated')
      toast.success(t('trade.rate.sent'))
    } catch (err) {
      if (isAlreadyRatedError(err)) {
        saveRated(sessionStore(), trade.id, 'already')
        setRated('already')
      } else {
        setRatingError(errorMessage(err, t('trade.rate.failed')))
      }
    } finally {
      setSubmittingRating(false)
    }
  }

  return (
    <div className="space-y-4">
      <TradeHeader
        title={title}
        tradeId={trade.id}
        createdAtLabel={formatDateTime(trade.createdAt)}
        asset={<AssetNetworkLabel asset={trade.asset} />}
        leading={(<>
          <Link to="/" className="inline-flex min-h-11 items-center gap-1.5 text-sm text-brand-text-secondary hover:text-brand-text">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" /> {t('trade.page.back')}
          </Link>
          <Link to={`/trade/${trade.id}/record`} className="ml-4 inline-flex min-h-11 items-center text-sm text-brand-text-secondary underline hover:text-brand-text">{t('record.open')}</Link>
        </>)}
      />

      {/* The counterparty is in its own block (with presence and the chat), not in the amounts. */}
      <TradeAmountsStrip
        items={isBuyer ? [
          { label: t(payLabelKey(!!dispute)), value: totalLabel, sub: totalSub },
          { label: t(assetLabelKey(!!dispute)), value: `${qty(trade.amount)} ${short}`, sub: <AssetNetworkLabel asset={trade.asset} /> },
          priceItem,
        ] : isSeller ? [
          { label: t('trade.amounts.youSell'), value: `${qty(trade.amount)} ${short}`, sub: <AssetNetworkLabel asset={trade.asset} /> },
          { label: t(receiveLabelKey(!!dispute)), value: totalLabel, sub: totalSub },
          priceItem,
        ] : [
          { label: t('trade.amounts.quantity'), value: `${qty(trade.amount)} ${short}`, sub: <AssetNetworkLabel asset={trade.asset} /> },
          { label: t('trade.amounts.tradeValue'), value: totalLabel, sub: totalSub },
          priceItem,
        ]}
      />

      <TradeRail steps={state.steps} status={state.status} baton={baton} viewer={viewerSide} />

      {/* Desktop: stage, Registro and Ferramentas on the left, counterparty and chat on the right.
          Phones (DOM order): stage -> counterparty and chat -> Registro -> Ferramentas. */}
      {/* The aside width is the viewer's, set with the divider (AsideResizer); 400 px by default. */}
      <div ref={aside.gridRef} style={aside.style} className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_var(--trade-aside-w)] lg:grid-rows-[auto_auto_1fr] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4 lg:col-start-1 lg:row-start-1">
          {/* CTO 29, demo: R0 is asked only once an escrow is open (one prompt per page load). */}
          {/* An open dispute is the current state: its panel below replaces the action card instead of repeating it. */}
          {commitmentGate({ pending: commitmentPending, hasKey: !!keypair, hasCounterpartyKey: !!counterpartyPublicKeyHex }) === 'locked' ? (
            <Alert tone="warning" title={t('trade.commitment.lockedTitle')}>
              <p>{t('trade.commitment.locked')}</p>
              <Button variant="secondary" onClick={requestUnlock} className="mt-2 min-h-11">{t('auth.unlock.action')}</Button>
            </Alert>
          ) : commitmentPending && keypair && counterpartyPublicKeyHex ? (
            <CommitmentStep
              key={trade.id}
              trade={trade}
              userId={user!.id}
              keypair={keypair}
              counterpartyKey={counterpartyPublicKeyHex}
              messages={messages}
              chatState={chatState}
              onRetryChat={retryChat}
              sendSealed={(content) => {
                if (chatState !== 'open' || !channelRef.current) return false
                try { channelRef.current.send({ content, msgType: 'ENCRYPTED_TEXT' }); return true } catch { return false }
              }}
              onReady={(focusNext) => { setCommittedTradeId(trade.id); if (focusNext) setFocusStep(true) }}
              onCancelTrade={canCancelTrade({ tradeStatus: trade.status, hasEscrow: false, isBuyer, isSeller }) ? () => setConfirmStep('cancelTrade') : undefined}
            />
          ) : escrowStatus === 'DISPUTED' && dispute ? null : actionCardShown ? (
            <CurrentActionCard
              cardRef={stepRef}
              view={state.action}
              acting={acting}
              onAction={(a) => ({ createEscrow: handleCreateEscrow, lock: handleLockFunds, markPaymentSent: () => setConfirmStep('markPaid'), release: () => setConfirmRelease(true), expiryRecovery: () => setConfirmStep('expiry') })[a]()}
              onOpenDispute={() => setShowDisputeForm(true)}
              disputeTriggerRef={disputeTriggerRef}
              // Any escrow (the trade's record or one just created here) hides it, whatever its status.
              onCancelTrade={canCancelTrade({ tradeStatus: trade.status, hasEscrow: !!trade.escrowId || !!escrow, isBuyer, isSeller }) ? () => setConfirmStep('cancelTrade') : undefined}
              // The seller's exit with funds locked: a MULTISIG refund round, never offered while any round exists.
              onRefund={isSeller && escrow?.type === 'MULTISIG' && escrowStatus === 'FUNDS_LOCKED' && pending.status === 'none' ? () => setConfirmStep('refund') : undefined}
            >
              {countdown}
              {actionError && <Alert tone="danger" size="sm" live title={t('trade.actionError.title')} className="mt-3">{actionError}{(actionError === t('escrow.error.spendAlreadySent') || actionError === t('escrow.gen2.spend.recorded')) && <SpendReportChannel />}</Alert>}
              {payoutPending && <Alert tone="warning" size="sm" title={t('trade.payoutRecord.title')} className="mt-3">{t(`trade.payoutRecord.${payoutPending === 'mine' && canRecordPayout() ? 'mineAction' : payoutPending}`)}</Alert>}
              {payoutPending === 'mine' && viewerRole !== 'other' && canRecordPayout() && <PayoutRecordCard role={viewerRole} busy={acting} onRecord={handleRecordPayout} />}
              {fundingView && <FundingInstructionCard view={fundingView} />}
              {escrow && depositsReadShown(escrow) && <EscrowDepositsSection escrowId={escrow.id} escrowStatus={escrowStatus} />}
              {gen2Panel}
              {state.payoutStep === 'checkFailed' && escrow?.type !== 'MULTISIG_TAPROOT' && (
                <div className="mt-4 pt-4 border-t border-brand-border-subtle flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <p role="status" className="text-sm text-brand-text-secondary">{t('trade.payout.checkFailed')}</p>
                  <Button variant="outline" onClick={() => setPayoutCheckRun((n) => n + 1)} className="min-h-11 shrink-0 text-sm">{t('trade.page.retry')}</Button>
                </div>
              )}
              {state.payoutStep === 'missing' && escrow?.type !== 'MULTISIG_TAPROOT' && (
                // M8-R2 — the BENEFICIARY registers their OWN destination
                // (setPayoutAddress()); the seller never chooses it. Release
                // resolves this address server-side and fails without one.
                <div className="mt-4 pt-4 border-t border-brand-border-subtle">
                  <p className="text-sm font-semibold text-brand-text">{t('trade.payout.missingTitle')}</p>
                  <p className="mt-0.5 text-sm text-brand-text-secondary">
                    {t('trade.payout.missingDescription', { asset: ASSET_LABELS[trade.asset] })}
                  </p>
                  {payoutForm(false)}
                </div>
              )}
              {paymentInCard && <div className="mt-4">{paymentInstructions}</div>}
              {signing(true)}
              {!isBuyer && !isSeller && (
                <p className="mt-3 text-sm text-brand-text-secondary">{t('trade.page.notParty')}</p>
              )}
            </CurrentActionCard>
          ) : (
            <section
              aria-labelledby="dispute-form-title"
              className="rounded-lg border border-brand-border-subtle bg-brand-elevated p-4"
              onKeyDown={(e) => { if (e.key === 'Escape') cancelDisputeForm() }}
            >
              <h2 id="dispute-form-title" className="text-heading text-brand-text">{t('trade.action.openDispute')}</h2>
              <label htmlFor="dispute-reason" className="mt-2 block text-sm text-brand-text-secondary">{t('trade.disputeForm.describeReason')}</label>
              <Textarea
                id="dispute-reason"
                autoFocus
                value={disputeReason}
                onChange={(e) => setDisputeReason(e.target.value)}
                className="mt-1 w-full"
                rows={3}
              />
              <SafetyCenterLink page="incident" className="mt-1 text-sm">{t('shell.safetyCenter.ifSomethingWrong')}</SafetyCenterLink>
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <Button variant="destructive" onClick={handleOpenDispute} loading={acting} className="min-h-11 text-sm">{t('trade.disputeForm.confirm')}</Button>
                <Button variant="outline" onClick={cancelDisputeForm} className="min-h-11 text-sm">{t('common.cancel')}</Button>
              </div>
            </section>
          )}

          {/* Escrow.disputes (2026-08-03) — getEscrow() surfaces the dispute
              to both parties. Evidence/contest/appeal are real,
              trade-party-only actions (dispute.service.ts's own 403 check). */}
          {dispute && (
            <TradeDisputePanel
              dispute={dispute}
              isBuyer={isBuyer}
              isSeller={isSeller}
              acting={acting}
              evidenceNote={evidenceNote}
              partyLabel={partyLabel}
              openedByLabel={(pid) => t(disputeOpenedByKey(pid, { userId: user?.id, buyerId: trade.buyerId, sellerId: trade.sellerId }))}
              focusOnOpen={focusDispute}
              onFocused={() => setFocusDispute(false)}
              onEvidenceNoteChange={setEvidenceNote}
              onSubmitEvidence={handleSubmitEvidence}
              onContestAutoResolution={() => {
                setDisputeSummary([
                  ...(dispute.autoResolutionRecommendation ? [{ label: t('trade.confirm.contest.suggestion'), value: DISPUTE_RULING_LABEL[dispute.autoResolutionRecommendation] }] : []),
                  ...(dispute.autoResolutionDeadline ? [{ label: t('trade.dispute.contestDeadline'), value: formatDateTime(dispute.autoResolutionDeadline) }] : []),
                ])
                setConfirmStep('contest')
              }}
              onAppeal={() => {
                setDisputeSummary([
                  { label: t('trade.confirm.appeal.ruling'), value: dispute.ruling ? (DISPUTE_RULING_LABEL[dispute.ruling] ?? dispute.ruling) : t('trade.confirm.appeal.rulingMissing') },
                  { label: t('trade.confirm.appeal.round'), value: String(dispute.appealRound + 1) },
                ])
                setConfirmStep('appeal')
              }}
              appealView={appealView}
              demo={isDemoMode()}
              notice={disputeNotice}
              escrowStatus={escrowStatus}
              onDeadlinePassed={rereadOnDeadline}
              onRetryAppealView={() => setAppealViewKey((k) => k + 1)}
              onRetryRefresh={() => { if (disputeNotice) void refreshDispute(disputeNotice.block, disputeNotice.cause ?? 'unknown') }}
              turnLabel={escrowStatus === 'DISPUTED' ? baton?.text : null}
            >
              {!actionCardShown && <>{countdown}{signing(true)}</>}
            </TradeDisputePanel>
          )}
          {/* The action card is skipped for a loaded dispute, so the deposit read is shown here instead. */}
          {escrowStatus === 'DISPUTED' && dispute && escrow && depositsReadShown(escrow) && <EscrowDepositsSection escrowId={escrow.id} escrowStatus={escrowStatus} />}
          {!actionCardShown && gen2Panel}
          {/* Dispute form open (no dispute yet): the round stays visible on its own. */}
          {!actionCardShown && !dispute && signing(false)}

          {rateTarget && (
            <RateCounterpartyCard
              copy={rateCopy}
              doneText={rated === 'rated' ? t('trade.rate.done') : rated === 'already' ? t('trade.rate.already') : null}
              submitting={submittingRating}
              error={ratingError}
              onSubmit={handleRate}
            />
          )}

          {!paymentInCard && paymentInstructions}
        </div>

        {/* Desktop: the aside stays in view under the 56px top bar and the chat takes the height left below the counterparty. */}
        <aside id="trade-aside" className="relative flex min-w-0 flex-col gap-4 lg:col-start-2 lg:row-start-1 lg:row-span-3 lg:sticky lg:top-[4.5rem] lg:h-[calc(100dvh-5.5rem)]" aria-label={t('trade.page.asideLabel')}>
          <AsideResizer width={aside.width} max={aside.max} onChange={aside.set} controls="trade-aside" />
          <TradeParties buyer={buyer} seller={seller} currentUserId={user?.id} counterpartyOnline={counterpartyOnline}>
            <Button
              variant="outline"
              onClick={() => setChatOpen((o) => !o)}
              aria-expanded={chatOpen}
              aria-controls="trade-chat"
              className="mt-1 w-full h-auto min-h-10 whitespace-normal lg:hidden"
            >
              <MessageSquare className="size-icon-sm" aria-hidden="true" />
              {chatOpen ? t('trade.chat.toggleHide') : t('trade.chat.toggleOpen', { count: messages.length })}
            </Button>
          </TradeParties>
          <div id="trade-chat" className={cn('lg:min-h-0 lg:flex-1', chatOpen ? '' : 'hidden lg:block')}>
            <ChatWindow
              messages={messages}
              historyRead={historyRead}
              currentUserId={user?.id}
              onSend={handleSend}
              connection={chatState}
              onRetry={retryChat}
              encryptionEnabled={encryptionEnabled}
              onToggleEncryption={setEncryptionEnabled}
              encryptionAvailable={!!keypair && !!counterpartyPublicKeyHex}
              counterpartyName={counterpartyName ?? undefined}
              counterpartyOnline={counterpartyOnline}
              keepHere={!finished}
            />
          </div>
        </aside>

        <div className="min-w-0 lg:col-start-1 lg:row-start-2">
          <TradeSpecs title={t('trade.record.title')} groups={registro} />
        </div>

        {/* Ferramentas: secondary tools, collapsed. Nothing here is a step of the trade. */}
        <details className="group min-w-0 self-start lg:col-start-1 lg:row-start-3">
          <summary className="flex min-h-9 touch:min-h-11 w-fit cursor-pointer items-center gap-2 rounded-md text-sm font-semibold text-brand-text underline-offset-4 hover:underline">
            <ChevronRight className="size-icon-sm transition-transform duration-short ease-standard group-open:rotate-90" aria-hidden="true" />
            {t('trade.page.tools')}
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            {/* A pre-trade proceed/hold/reject read: nothing to act on once the escrow is terminal, disputed or expired. */}
            {state.open
              ? <AgentRiskCard asset={trade.asset} side={isBuyer ? 'BUY' : 'SELL'} maxValue={Number(trade.totalUsd)} minValue={Number(trade.totalUsd)} />
              : <p className="text-sm text-brand-text-secondary">{t('trade.page.agentClosed')}</p>}
            {isBuyer && payoutAddress && !signedRecords && (
              <details className="rounded-lg border border-brand-border-subtle bg-brand-surface px-4">
                <summary className="flex min-h-9 touch:min-h-11 cursor-pointer items-center text-sm font-semibold text-brand-text underline-offset-4 hover:underline">{t('trade.payout.change')}</summary>
                <div className="pb-4">{payoutForm(true)}</div>
              </details>
            )}
          </div>
        </details>
      </div>

      <ConfirmActionDialog
        open={confirmRelease}
        onOpenChange={setConfirmRelease}
        title={t('trade.confirm.release.title')}
        summary={[
          { label: t('trade.confirm.release.amount'), value: `${qty(trade.amount)} ${short} — ${ASSET_LABELS[trade.asset]}` },
          { label: t('trade.record.tradeValueUsd'), value: totalLabel },
          ...(buyer.displayName ? [{ label: t('trade.parties.buyer'), value: buyer.displayName }] : []), // no name on record: the row is left out
          { label: t('trade.confirm.currentState'), value: ESCROW_STATE_LABEL[escrowStatus] },
        ]}
        warnings={[
          ...releaseCheckKeys(tradeMethod).map((k) => t(k)),
          t('trade.confirm.release.warnAmount'),
        ]}
        consequence={t('trade.confirm.release.consequence')}
        confirmLabel={t('trade.confirm.release.confirm')}
        busy={acting}
        onConfirm={async () => {
          await handleReleaseFunds()
          setConfirmRelease(false)
        }}
      />

      <ConfirmActionDialog
        open={confirmStep === 'markPaid'}
        onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
        title={t('trade.confirm.markPaid.title')}
        summary={[
          { label: t('trade.confirm.markPaid.amountUsd'), value: totalLabel },
          { label: t('trade.record.paymentMethod'), value: methodLabel ?? t('trade.record.notInformed') },
          ...(seller.displayName ? [{ label: t('trade.parties.seller'), value: seller.displayName }] : []), // no name on record: the row is left out
          { label: t('trade.confirm.currentState'), value: ESCROW_STATE_LABEL[escrowStatus] },
        ]}
        warnings={[
          t(markPaidNoteKey(tradeMethod)),
          t('trade.confirm.markPaid.warnAccount'),
        ]}
        consequence={t('trade.confirm.markPaid.consequence')}
        confirmLabel={t('trade.confirm.markPaid.confirm')}
        busy={acting}
        onConfirm={async () => {
          await handleMarkPaymentSent()
          setConfirmStep(null)
        }}
      />

      <ConfirmActionDialog
        open={confirmStep === 'cancelTrade'}
        onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
        title={t('trade.confirm.cancelTrade.title')}
        consequence={t('trade.confirm.cancelTrade.consequence')}
        confirmLabel={t('trade.action.cancelTrade')}
        cancelLabel={t('trade.confirm.cancelRound.back')}
        tone="danger"
        busy={acting}
        onConfirm={async () => {
          await handleCancelTrade()
          setConfirmStep(null)
        }}
      />

      <ConfirmActionDialog
        open={confirmStep === 'expiry'}
        onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
        title={t('trade.confirm.expiry.title')}
        consequence={t('trade.confirm.expiry.consequence')}
        confirmLabel={t('escrow.action.expired.recover')}
        cancelLabel={t('trade.confirm.cancelRound.back')}
        busy={acting}
        onConfirm={async () => {
          await handleExpiryRecovery()
          setConfirmStep(null)
        }}
      />

      <ConfirmActionDialog
        open={confirmStep === 'refund'}
        onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
        title={t('trade.confirm.refund.title')}
        summary={[
          { label: t('trade.confirm.release.amount'), value: `${qty(trade.amount)} ${short} — ${ASSET_LABELS[trade.asset]}` },
          ...(buyer.displayName ? [{ label: t('trade.parties.buyer'), value: buyer.displayName }] : []), // no name on record: the row is left out
          { label: t('trade.confirm.currentState'), value: ESCROW_STATE_LABEL[escrowStatus] },
        ]}
        consequence={t('trade.confirm.refund.consequence')}
        confirmLabel={t('trade.action.cancelAndRefund')}
        cancelLabel={t('trade.confirm.cancelRound.back')}
        tone="danger"
        busy={acting}
        onConfirm={async () => {
          await handleStartRefund()
          setConfirmStep(null)
        }}
      />

      {dispute && (
        <ConfirmActionDialog
          open={confirmStep === 'contest'}
          onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
          title={t('trade.confirm.contest.title')}
          summary={disputeSummary}
          consequence={t('trade.confirm.contest.consequence')}
          confirmLabel={t('trade.dispute.contest')}
          busy={acting}
          onConfirm={async () => {
            await handleContestAutoResolution()
            setConfirmStep(null)
          }}
        />
      )}

      {dispute && (
        <ConfirmActionDialog
          open={confirmStep === 'appeal'}
          onOpenChange={(open) => { if (!open) setConfirmStep(null) }}
          title={t('trade.confirm.appeal.title')}
          summary={disputeSummary}
          warnings={[t('trade.confirm.appeal.warnRefuse')]}
          consequence={t('trade.confirm.appeal.consequence')}
          confirmLabel={t('trade.dispute.appealAction')}
          busy={acting}
          onConfirm={async () => {
            await handleAppeal()
            setConfirmStep(null)
          }}
        />
      )}

      {roundDialog?.kind === 'sign' && (
        <ConfirmActionDialog
          open
          onOpenChange={(open) => { if (!open) setRoundDialog(null) }}
          title={t('trade.confirm.sign.title')}
          summary={roundDialog.summary}
          warnings={[t('trade.confirm.sign.warnAddress')]}
          consequence={t('trade.confirm.sign.consequence')}
          confirmLabel={t('trade.confirm.sign.confirm')}
          busy={acting}
          onConfirm={async () => {
            await handleSignPending(roundDialog)
            setRoundDialog(null)
          }}
        />
      )}

      {roundDialog?.kind === 'cancel' && (
        <ConfirmActionDialog
          open
          onOpenChange={(open) => { if (!open) setRoundDialog(null) }}
          title={t('trade.confirm.cancelRound.title')}
          summary={roundDialog.summary}
          consequence={t('trade.confirm.cancelRound.consequence')}
          confirmLabel={t('trade.confirm.cancelRound.confirm')}
          cancelLabel={t('trade.confirm.cancelRound.back')}
          tone="danger"
          busy={acting}
          onConfirm={async () => {
            await handleCancelRound(roundDialog)
            setRoundDialog(null)
          }}
        />
      )}
    </div>
  )
}
