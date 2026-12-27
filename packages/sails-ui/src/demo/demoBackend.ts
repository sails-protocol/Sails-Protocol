/**
 * DEV-ONLY demonstration mode ("modo demonstração").
 *
 * Replaces the network-facing methods of the shared `sailsClient`
 * singleton with an in-memory, sessionStorage-persisted fake backend so
 * the whole Sails Market journey can be clicked through with no server.
 * Loaded only from main.tsx behind `import.meta.env.DEV`, so production
 * builds never contain it. Client-side cryptography (keypair generation,
 * passphrase encryption, the arbiter's authority-decision signature) stays
 * real; only the server round trips are fake. Every escrow is type MOCK
 * (single-call release, no PSBT, no escrow signatures).
 */
import { SailsError, SailsForbiddenError, SailsNotFoundError, SailsValidationError } from '@satsails/p2p-trading-sdk'
import type {
  ChatMessageEvent, CounterProposal, Dispute, DisputeRuling, Escrow, EscrowPendingTransaction, Intent, IntentRiskAssessment, Message, Offer, Participant,
  PublicOfferDetail, ReputationScore, Trade, TradeIntentPayload, TradeProposal, Vouch, WebSocketChannel,
} from '@satsails/p2p-trading-sdk'
import { sailsClient } from '../lib/sailsClient'
import { DEMO_FLAG_KEY, type DemoNoModelMarker } from '../lib/demoMarkers'
import { setDemoHooks } from '../lib/demoHooks'
import { MAX_PAYMENT_METHODS } from '../lib/paymentMethods'
import type { DisputeAppealView } from '../lib/disputeAppeal'
import { LOCALE_STORAGE_KEY } from '../lib/locale'
import { THEME_STORAGE_KEY } from '../lib/themePreference'

const FLAG_KEY = DEMO_FLAG_KEY
const STATE_KEY = 'sails_demo_state_v7'
// The encrypted escrow keypair useEscrowKey keeps in localStorage: never stored in demo mode (MOCK escrows sign
// nothing and the demo MULTISIG round is never signed here). Every other localStorage key, the passphrase-encrypted
// identity key included, goes to sessionStorage, so the next sign-in unlocks the same key like the real app and real
// localStorage is untouched.
const DISCARDED_KEYS = new Set(['sails_ui_escrow_keypair'])
const SHADOW_PREFIX = 'sails_demo_shadow:'
/** Every demo login is this one fictional participant, whatever key the login generated. */
const ME = 'demo-me'
const JUDGE = 'demo-0e55'
const APPEAL_PANEL = 'demo-0f66'
/** Trade id the demo controls navigate through to make Trade.tsx refetch. */
export const REFRESH_TRADE_ID = 'demo-refresh'
export const UNAVAILABLE = 'Não disponível no modo demonstração'
const DEMO_SUGGESTION =
  'Sugestão de exemplo do modo demonstração (nenhum modelo foi consultado). É só uma recomendação, não uma decisão: o árbitro decide e qualquer parte pode contestar.'

interface DemoState {
  participants: Participant[]
  offers: DemoOffer[]
  trades: Trade[]
  escrows: Escrow[]
  messages: Message[]
  payoutAddresses: { participantId: string; asset: Trade['asset']; address: string }[]
  vouches: Vouch[]
  intents: Intent<TradeIntentPayload>[]
  /** Dev fixture only: a signing round per escrow id, seeded by screenshot scripts through sessionStorage. Never set by the demo itself. */
  pendingTxs?: Record<string, unknown>
  /** reputation.rate() records (informational, never part of reputationScore). Optional: older saved states lack it. */
  ratings?: { tradeId: string; raterId: string; ratedId: string; score: number; comment?: string; createdAt: string }[]
}

/** Demo-only: several payment methods per offer (fictional), read by lib/demoMarkers.ts. The real Offer has one until issue #735. */
type DemoOffer = Offer & { demoPaymentMethods?: Offer['paymentMethod'][] }

interface Evidence { type: string; uri?: string; note?: string; submittedBy: string; submittedAt: string }

const now = () => new Date().toISOString()
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString()
const daysAhead = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()

// `verified` stays false for everyone: the backend never sets it and no verification criterion exists
// (DECISIONS.md, 2026-11-21), so the demo does not show a "Verificado" seal either.
function participant(id: string, displayName: string, reputationScore: number, totalTrades: number, disputeCount: number, _verified: boolean): Participant {
  return {
    id, publicKey: id.replace(/[^0-9a-f]/g, '').padEnd(64, '0'), displayName, peerId: null,
    reputationScore, totalTrades, disputeCount, totalVolumeBtc: '0', verified: false,
    createdAt: daysAgo(400), updatedAt: daysAgo(1),
  }
}

function offer(id: string, userId: string, o: Pick<DemoOffer, 'asset' | 'side' | 'priceUsd' | 'minAmount' | 'maxAmount' | 'paymentMethod' | 'paymentDetails' | 'description' | 'demoPaymentMethods'>, age: number): DemoOffer {
  return { id, userId, priceBrl: null, status: 'ACTIVE', network: null, createdAt: daysAgo(age), updatedAt: daysAgo(age), ...o }
}

function mockEscrow(t: Trade, status: Escrow['status'], at: string, disputes: Dispute[] = []): Escrow {
  const funded = status !== 'CREATED'
  return {
    id: `${t.id}-escrow`, tradeId: t.id, type: 'MOCK', status, lockedAmount: t.amount, asset: t.asset,
    network: null, multisigAddr: null, txLockId: null, txLockVout: null, fundedAmount: funded ? t.amount : null, txReleaseId: null,
    timelockHours: 72, lockedAt: funded ? at : null, expiresAt: funded ? new Date(Date.parse(at) + 72 * 3_600_000).toISOString() : null,
    releasedAt: ['COMPLETED', 'REFUNDED', 'SPLIT'].includes(status) ? at : null, createdAt: at, updatedAt: at,
    disputes, participantKeys: [], feePolicyVersionId: null, snapshotProtocolFeeRate: null, snapshotPayerModel: null,
    snapshotEconomicBasis: null, snapshotFeeCollectionAddress: null, snapshotFeeCollectionWaivedPreFunding: null, custodyModel: null,
  }
}

// The one demo MULTISIG escrow (fictional address and outpoint): its refund round is the seller's exit with funds
// locked ("Cancelar e devolver"). This interface never signs it (MULTISIG_SIGNING_HOLD); the simulated buyer does.
function multisigEscrow(t: Trade, status: Escrow['status'], at: string): Escrow {
  return {
    ...mockEscrow(t, status, at), type: 'MULTISIG', multisigAddr: 'tb1q-exemplo-ficticio-demo', txLockId: 'de'.repeat(32), txLockVout: 0,
    custodyModel: 'client-held-buyer-seller-keys-server-held-arbiter',
  }
}

function seedTrade(id: string, o: Offer, buyerId: string, sellerId: string, amount: string, at: string, status: Trade['status']): Trade {
  return {
    id, offerId: o.id, buyerId, sellerId, asset: o.asset, amount, priceUsd: o.priceUsd,
    totalUsd: (Number(amount) * Number(o.priceUsd)).toFixed(2), status, escrowId: null, network: null,
    completedAt: status === 'COMPLETED' ? at : null, cancelledAt: status === 'CANCELLED' ? at : null, createdAt: at, updatedAt: at,
  }
}

const evidence = (submittedBy: string, note: string, at: string): Evidence => ({ type: 'text', note, submittedBy, submittedAt: at })

function newDispute(tradeId: string, escrowId: string, openedBy: string, arbiterId: string, reason: string, at: string, patch: Partial<Dispute> = {}): Dispute {
  return {
    id: `${tradeId}-dispute`, tradeId, escrowId, openedBy, reason, evidence: [], arbiterId,
    status: 'OPENED', ruling: null, resolvedAt: null, appealRound: 0, previousRuling: null, previousArbiterId: null,
    autoResolutionRecommendation: null, autoResolutionConfidence: null, autoResolutionReasoning: null,
    autoResolutionDeadline: null, autoResolved: false, createdAt: at, updatedAt: at, ...patch,
  }
}

/** Who a recorded ruling went against: RELEASE pays the buyer (seller loses), REFUND returns to the seller (buyer loses). */
function loserOf(d: Pick<Dispute, 'ruling'>, t: Pick<Trade, 'buyerId' | 'sellerId'>): string | null {
  return d.ruling === 'RELEASE' ? t.sellerId : d.ruling === 'REFUND' ? t.buyerId : null
}

/**
 * Demo-only rating summaries and sign-up dates (fictional), read through lib/demoMarkers.ts. No endpoint
 * reads ratings back yet (LOOSE_WIRES.readRatings) and the public seller has no sign-up date
 * (LOOSE_WIRES.publicMemberSince). Erin (the demo viewer) has none, to show the empty case.
 */
const DEMO_TRADER_EXTRAS: Record<string, { demoRatings: { average: number; count: number }; demoMemberSince: string }> = {
  'demo-0a11': { demoRatings: { average: 4.9, count: 41 }, demoMemberSince: '2025-01-15T12:00:00Z' }, // Alice
  'demo-0b22': { demoRatings: { average: 4.8, count: 126 }, demoMemberSince: '2024-03-15T12:00:00Z' }, // Boreal OTC
  'demo-0d44': { demoRatings: { average: 4.7, count: 233 }, demoMemberSince: '2023-08-15T12:00:00Z' }, // Kestrel Câmbio
  'demo-0c33': { demoRatings: { average: 4.6, count: 12 }, demoMemberSince: '2025-09-15T12:00:00Z' }, // Bob
}

// Obviously fictional traders, offers, trades and disputes; prices in USD like the real discover() route.
function seed(): DemoState {
  const g = 'demo-0a11', f = 'demo-0b22', m = 'demo-0c33', a = 'demo-0d44'
  const offers: DemoOffer[] = [
    offer('demo-offer-1', g, { asset: 'BTC', side: 'SELL', priceUsd: '97450', minAmount: '0.001', maxAmount: '0.05', paymentMethod: 'PIX', demoPaymentMethods: ['PIX', 'TED', 'BANK_TRANSFER'], paymentDetails: 'Chave PIX fictícia: gaivota@exemplo.invalid', description: 'Oferta de exemplo do modo demonstração.' }, 2),
    offer('demo-offer-2', f, { asset: 'BTC', side: 'BUY', priceUsd: '96900', minAmount: '0.005', maxAmount: '0.2', paymentMethod: 'BANK_TRANSFER', demoPaymentMethods: ['BANK_TRANSFER', 'PIX', 'TED', 'CRYPTO_DIRECT'], paymentDetails: null, description: 'Compro BTC — exemplo fictício.' }, 1),
    offer('demo-offer-3', m, { asset: 'USDT_TRC20', side: 'SELL', priceUsd: '1.002', minAmount: '50', maxAmount: '2000', paymentMethod: 'PIX', paymentDetails: 'Chave PIX fictícia: mare-mansa@exemplo.invalid', description: null }, 3),
    offer('demo-offer-4', a, { asset: 'USDT_ERC20', side: 'BUY', priceUsd: '0.998', minAmount: '100', maxAmount: '5000', paymentMethod: 'TED', demoPaymentMethods: ['TED', 'PIX', 'BANK_TRANSFER'], paymentDetails: null, description: 'Compro USDT — exemplo fictício.' }, 5),
    offer('demo-offer-5', a, { asset: 'BTC', side: 'SELL', priceUsd: '97800', minAmount: '0.0005', maxAmount: '0.01', paymentMethod: 'TED', paymentDetails: 'Banco Fictício 000, ag. 0001, conta 12345-6', description: null }, 4),
    // Official catalog pair (CTO 28, #734): the demo never offers a legacy rail such as USDT on Liquid.
    offer('demo-offer-6', g, { asset: 'USDT_TRC20', side: 'SELL', priceUsd: '1.004', minAmount: '20', maxAmount: '1500', paymentMethod: 'BANK_TRANSFER', paymentDetails: 'Dados bancários fictícios (exemplo).', description: null }, 6),
    offer('demo-offer-me-1', ME, { asset: 'BTC', side: 'SELL', priceUsd: '97600', minAmount: '0.001', maxAmount: '0.02', paymentMethod: 'PIX', paymentDetails: 'Chave PIX fictícia: voce-demo@exemplo.invalid', description: 'Minha oferta de exemplo (modo demonstração).' }, 3),
    { ...offer('demo-offer-me-2', ME, { asset: 'USDT_TRC20', side: 'BUY', priceUsd: '0.999', minAmount: '100', maxAmount: '1000', paymentMethod: 'TED', paymentDetails: null, description: null }, 9), status: 'PAUSED' },
  ]
  const o = (id: string) => offers.find((x) => x.id === id)!
  const trades: Trade[] = []
  const escrows: Escrow[] = []
  const add = (t: Trade, status?: Escrow['status'], disputes?: (escrowId: string) => Dispute[], escrow = mockEscrow) => {
    trades.push(t)
    if (!status) return
    const e = escrow(t, status, t.updatedAt)
    e.disputes = disputes ? disputes(e.id) : []
    t.escrowId = e.id
    escrows.push(e)
  }

  // Demo user's own history: older completed trades first (fictional), so the profile, the stats and the Merchant
  // path read one coherent person.
  const older: [string, string, string][] = [['demo-offer-1', '0.004', 'b'], ['demo-offer-2', '0.01', 's'], ['demo-offer-3', '120', 'b'], ['demo-offer-4', '400', 's']]
  for (let i = 0; i < 16; i++) {
    const [offerId, amount, role] = older[i % older.length]
    const of = o(offerId)
    const [buyerId, sellerId] = role === 'b' ? [ME, of.userId] : [of.userId, ME]
    add(seedTrade(`${(0x1000 + i).toString(16)}aa0-demo-o${i + 1}`, of, buyerId, sellerId, amount, daysAgo(60 + i * 18), 'COMPLETED'), 'COMPLETED')
  }
  add(seedTrade('5c1e9a02-demo-h1', o('demo-offer-1'), ME, g, '0.01', daysAgo(20), 'COMPLETED'), 'COMPLETED')
  add(seedTrade('8b3d0f14-demo-h2', o('demo-offer-2'), f, ME, '0.02', daysAgo(12), 'COMPLETED'), 'COMPLETED')
  add(seedTrade('2e7a4c91-demo-h3', o('demo-offer-4'), a, ME, '250', daysAgo(45), 'COMPLETED'), 'COMPLETED')
  add(seedTrade('9d0b6e35-demo-h4', o('demo-offer-3'), ME, m, '300', daysAgo(8), 'CANCELLED'))
  // Before any escrow: the seller has not created it yet, so either party may still cancel the trade.
  add(seedTrade('e5a17c3b-demo-p1', o('demo-offer-6'), ME, g, '150', daysAgo(0.02), 'PENDING'))
  add(seedTrade('a9c42e61-demo-p2', o('demo-offer-me-1'), f, ME, '0.002', daysAgo(0.03), 'PENDING'))
  add(seedTrade('4a8f2d60-demo-h5', o('demo-offer-5'), ME, a, '0.005', daysAgo(29), 'CANCELLED'), 'REFUNDED', (eid) => [
    newDispute('4a8f2d60-demo-h5', eid, ME, JUDGE, 'O vendedor diz que o TED não chegou (exemplo fictício).', daysAgo(30), {
      status: 'RESOLVED', ruling: 'REFUND', resolvedAt: daysAgo(29),
      evidence: [evidence(ME, 'Comprovante de TED enviado às 14h (exemplo).', daysAgo(30)), evidence(a, 'O valor não apareceu na conta (exemplo).', daysAgo(30))],
    }),
  ])
  // Demo user's open trades: one waiting for the user's payment, one in dispute with an automatic suggestion to contest.
  add(seedTrade('7e2c5b18-demo-a1', o('demo-offer-3'), ME, m, '500', daysAgo(0.05), 'ACTIVE'), 'FUNDS_LOCKED')
  // The one demo trade that shows the gated fee breakdown, with "—" amounts (CTO 38 complement 1).
  Object.assign(escrows[escrows.length - 1], { demoFeeBreakdown: true })
  add(seedTrade('c41d9e73-demo-a2', o('demo-offer-6'), ME, g, '200', daysAgo(2), 'DISPUTED'), 'DISPUTED', (eid) => [
    newDispute('c41d9e73-demo-a2', eid, ME, JUDGE, 'Paguei em dinheiro no encontro e o vendedor não liberou (exemplo fictício).', daysAgo(2), {
      status: 'AUTO_PROPOSED', evidence: [evidence(ME, 'Recibo assinado no encontro (exemplo).', daysAgo(2))],
      autoResolutionRecommendation: 'RELEASE', autoResolutionConfidence: 0.62, autoResolutionReasoning: DEMO_SUGGESTION, autoResolutionDeadline: daysAhead(1),
    }),
  ])
  // C12 contest of the decision (fictional rules, DEMO_APPEAL_RULES): open with a demo deadline, sent, decided.
  // h5 above stays "not available", like every Day 0 rail.
  add(seedTrade('6f3b9a27-demo-h6', o('demo-offer-5'), ME, a, '0.004', daysAgo(1), 'DISPUTED'), 'DISPUTED', (eid) => [
    newDispute('6f3b9a27-demo-h6', eid, ME, JUDGE, 'O vendedor diz que o pagamento chegou incompleto (exemplo fictício).', daysAgo(1), {
      status: 'RESOLVED', ruling: 'REFUND', resolvedAt: daysAgo(0.25),
      evidence: [evidence(ME, 'Comprovante do valor total (exemplo).', daysAgo(1))],
    }),
  ])
  add(seedTrade('3c7d1e58-demo-h7', o('demo-offer-1'), ME, g, '0.006', daysAgo(4), 'DISPUTED'), 'DISPUTED', (eid) => [
    newDispute('3c7d1e58-demo-h7', eid, ME, JUDGE, 'O vendedor não reconheceu o PIX (exemplo fictício).', daysAgo(4), {
      status: 'APPEALED', appealRound: 1, previousRuling: 'REFUND', previousArbiterId: JUDGE, arbiterId: APPEAL_PANEL,
      evidence: [evidence(ME, 'Comprovante PIX de exemplo, id E111-DEMO.', daysAgo(4))],
    }),
  ])
  add(seedTrade('0b9e4f72-demo-h8', o('demo-offer-2'), f, ME, '0.01', daysAgo(15), 'COMPLETED'), 'SPLIT', (eid) => [
    newDispute('0b9e4f72-demo-h8', eid, f, JUDGE, 'O comprador diz que pagou duas vezes (exemplo fictício).', daysAgo(16), {
      status: 'RESOLVED', ruling: 'SPLIT', resolvedAt: daysAgo(15), appealRound: 1, previousRuling: 'RELEASE', previousArbiterId: JUDGE, arbiterId: APPEAL_PANEL,
    }),
  ])
  // Funds locked in a MULTISIG escrow, the demo user selling: "Cancelar e devolver" starts the refund round.
  add(seedTrade('f2d84b17-demo-m1', o('demo-offer-me-1'), m, ME, '0.003', daysAgo(0.1), 'ACTIVE'), 'FUNDS_LOCKED', undefined, multisigEscrow)
  // The demo user selling with the deadline passed ("Pedir recuperação"), and a closed MULTISIG with no payout recorded.
  add(seedTrade('e1c0a5d2-demo-m2', o('demo-offer-me-1'), m, ME, '0.002', daysAgo(5), 'ACTIVE'), 'EXPIRED', undefined, multisigEscrow)
  add(seedTrade('c93b7a40-demo-m3', o('demo-offer-me-1'), m, ME, '0.001', daysAgo(1), 'COMPLETED'), 'COMPLETED', undefined, multisigEscrow)
  // Disputes between other fictional parties, assigned to the demo user as arbiter.
  add(seedTrade('b62f0a49-demo-x1', o('demo-offer-1'), f, g, '0.03', daysAgo(1), 'DISPUTED'), 'DISPUTED', (eid) => [
    newDispute('b62f0a49-demo-x1', eid, f, ME, 'Paguei via PIX e o vendedor não liberou os fundos (exemplo fictício).', daysAgo(1), {
      status: 'EVIDENCE_SUBMITTED',
      evidence: [evidence(f, 'Comprovante PIX de exemplo, id E000-DEMO.', daysAgo(1)), evidence(g, 'O PIX não caiu na minha conta (exemplo).', daysAgo(0.5))],
    }),
  ])
  add(seedTrade('1d8e7c25-demo-x2', o('demo-offer-4'), a, m, '1000', daysAgo(3), 'DISPUTED'), 'DISPUTED', (eid) => [
    newDispute('1d8e7c25-demo-x2', eid, m, ME, 'O comprador pediu cancelamento depois de os fundos estarem bloqueados (exemplo fictício).', daysAgo(3), {
      status: 'AUTO_PROPOSED', evidence: [evidence(m, 'Captura da conversa no chat (exemplo).', daysAgo(3))],
      autoResolutionRecommendation: 'REFUND', autoResolutionConfidence: 0.55, autoResolutionReasoning: DEMO_SUGGESTION, autoResolutionDeadline: daysAhead(2),
    }),
  ])

  // The demo user's numbers follow the same rule as the server (+2 per completed trade, -5 per lost dispute;
  // disputeCount counts every dispute, won or lost), from the trades above.
  const mine = trades.filter((t) => t.buyerId === ME || t.sellerId === ME)
  const completed = mine.filter((t) => t.status === 'COMPLETED')
  const myDisputes = escrows.flatMap((e) => e.disputes ?? []).filter((d) => mine.some((t) => t.id === d.tradeId))
  const lost = myDisputes.filter((d) => d.status === 'RESOLVED' && loserOf(d, trades.find((t) => t.id === d.tradeId)!) === ME).length
  const btcVolume = completed.filter((t) => t.asset === 'BTC').reduce((sum, t) => sum + Number(t.amount), 0)

  const msg = (tradeId: string, senderId: string, content: string, at: string): Message => ({ id: `${tradeId}-${at}`, tradeId, senderId, content, msgType: 'TEXT', readAt: null, createdAt: at })
  return {
    participants: [
      // Fictional people (Alice/Bob convention) and fictional companies. Scores follow the real rule
      // (reputation.service.ts): +2 per completed trade, -5 per lost dispute; disputeCount includes won ones.
      participant(g, 'Alice', 96, 48, 1, true), // 48*2, one dispute won
      participant(f, 'Boreal OTC', 311, 158, 2, true), // 158*2 - 1 lost*5 = 311
      participant(m, 'Bob', 42, 21, 0, false), // 21*2 = 42
      participant(a, 'Kestrel Câmbio', 614, 312, 3, true), // 312*2 - 2 lost*5 = 614
      participant(JUDGE, 'Frank', 80, 40, 0, true), // arbiter, 40*2
      participant(APPEAL_PANEL, 'Mediare Arbitragem', 110, 55, 0, true), // appeal panel, 55*2
      { ...participant(ME, 'Erin', completed.length * 2 - lost * 5, completed.length, myDisputes.length, false), totalVolumeBtc: btcVolume.toFixed(8) },
    ],
    offers, trades, escrows, vouches: [], intents: [],
    // The demo user already bought BTC (history above), so a BTC payout address exists; other assets show the registration flow.
    payoutAddresses: [{ participantId: ME, asset: 'BTC', address: 'endereco-ficticio-voce-demo-btc' }],
    messages: [
      msg('7e2c5b18-demo-a1', m, 'Olá! Fundos bloqueados no escrow, pode enviar o PIX (exemplo).', daysAgo(0.04)),
      msg('7e2c5b18-demo-a1', ME, 'Combinado, envio em alguns minutos (exemplo).', daysAgo(0.03)),
      msg('5c1e9a02-demo-h1', g, 'PIX recebido, liberando agora (exemplo).', daysAgo(20)),
      msg('8b3d0f14-demo-h2', f, 'Transferência feita, confere aí? (exemplo).', daysAgo(12)),
      msg('2e7a4c91-demo-h3', a, 'Obrigado pelo trade (exemplo).', daysAgo(45)),
      msg('9d0b6e35-demo-h4', ME, 'Desisti, vou cancelar este trade (exemplo).', daysAgo(8)),
      msg('4a8f2d60-demo-h5', ME, 'Enviei o TED, segue o comprovante na disputa (exemplo).', daysAgo(30)),
      msg('c41d9e73-demo-a2', g, 'Não recebi o dinheiro no encontro (exemplo).', daysAgo(2)),
    ],
  }
}

let state: DemoState = seed()
let currentId: string | null = null

function load() {
  try {
    const raw = sessionStorage.getItem(STATE_KEY)
    if (raw) state = JSON.parse(raw) as DemoState
  } catch { state = seed() }
}
function save() {
  try { sessionStorage.setItem(STATE_KEY, JSON.stringify(state)) } catch { /* state stays in memory */ }
}

/** `?demo=1` turns demo mode on for this tab, `?demo=0` off; otherwise the last choice in this tab. */
export function demoRequested(): boolean {
  const flag = new URLSearchParams(window.location.search).get('demo')
  try {
    if (flag === '1') sessionStorage.setItem(FLAG_KEY, '1')
    if (flag === '0') sessionStorage.removeItem(FLAG_KEY)
    return sessionStorage.getItem(FLAG_KEY) === '1'
  } catch {
    return flag === '1'
  }
}

/** Clears demo trades, offers and the demo identity, then starts over logged out. */
export function resetDemoAndReload() {
  try {
    // Every demo key (backend state, session, market state, shadowed localStorage) but the demo flag itself.
    for (const k of Object.keys(sessionStorage)) if (k.startsWith('sails_demo_') && k !== FLAG_KEY) sessionStorage.removeItem(k)
  } catch { /* nothing persisted */ }
  window.location.href = '/?demo=1'
}

function shadowLocalStorage() {
  const proto = Storage.prototype
  const { getItem, setItem, removeItem } = proto
  const isLocal = (store: Storage) => store === window.localStorage
  // The demo opens in the language and theme chosen in the app; a choice made in the demo stays in the demo.
  for (const key of [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY]) {
    const chosen = window.localStorage.getItem(key)
    if (chosen !== null && window.sessionStorage.getItem(SHADOW_PREFIX + key) === null) window.sessionStorage.setItem(SHADOW_PREFIX + key, chosen)
  }
  proto.getItem = function (key: string) {
    if (!isLocal(this)) return getItem.call(this, key)
    return DISCARDED_KEYS.has(key) ? null : getItem.call(window.sessionStorage, SHADOW_PREFIX + key)
  }
  proto.setItem = function (key: string, value: string) {
    if (!isLocal(this)) setItem.call(this, key, value)
    else if (!DISCARDED_KEYS.has(key)) setItem.call(window.sessionStorage, SHADOW_PREFIX + key, value)
  }
  proto.removeItem = function (key: string) {
    if (!isLocal(this)) removeItem.call(this, key)
    else removeItem.call(window.sessionStorage, SHADOW_PREFIX + key)
  }
}

// ---------- lookups ----------

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const notFound = (what: string, feminine = false) => new SailsNotFoundError(`${what} não ${feminine ? 'encontrada' : 'encontrado'} (modo demonstração)`)
function needMe(): string {
  if (!currentId) throw new Error('Entre no Sails primeiro (modo demonstração)')
  return currentId
}
function findParticipant(id: string) {
  const p = state.participants.find((x) => x.id === id)
  if (!p) throw notFound('Participante')
  return p
}
function findTrade(id: string) {
  const t = state.trades.find((x) => x.id === id)
  if (!t) throw notFound('Trade')
  return t
}
function findEscrow(id: string) {
  const e = state.escrows.find((x) => x.id === id)
  if (!e) throw notFound('Escrow')
  return e
}
function findDispute(id: string) {
  for (const e of state.escrows) for (const d of e.disputes ?? []) if (d.id === id) return d
  throw notFound('Disputa', true)
}
const allDisputes = () => state.escrows.flatMap((e) => e.disputes ?? [])
const isParty = (t: Trade, who: string) => who === t.buyerId || who === t.sellerId
function requireParty(d: Dispute) {
  const me = needMe()
  if (!isParty(findTrade(d.tradeId), me)) throw new SailsForbiddenError('Somente as partes do trade podem fazer isto (modo demonstração)')
  return me
}
// Same additive fields the node sends (SDK ReputationScore/PublicOfferSeller); the demo counts every dispute once.
function demoDisputeStats(p: Participant) {
  const disputeBase = Math.max(p.totalTrades, p.disputeCount)
  return { disputedTrades: p.disputeCount, disputeBase, disputeRateByTrade: disputeBase ? p.disputeCount / disputeBase : 0 }
}
function reputationOf(p: Participant): ReputationScore {
  return {
    participantId: p.id, total: p.reputationScore, tradeScore: p.reputationScore, volumeScore: p.reputationScore,
    settlementScore: p.reputationScore, disputeRate: p.totalTrades ? p.disputeCount / p.totalTrades : 0,
    totalTrades: p.totalTrades, cumulativeFeesObserved: '0',
    ...demoDisputeStats(p),
  }
}
const tradeWithOffer = (t: Trade): Trade => ({ ...t, offer: state.offers.find((o) => o.id === t.offerId) })
// Same rule as trade.service.ts tradeAsReadBy(): the offer's owner always reads its payment details, the other party from the lock until the end.
const tradeAsReadBy = (t: Trade, viewerId: string): Trade => {
  const escrow = state.escrows.find((e) => e.id === t.escrowId) ?? null
  const read = { ...tradeWithOffer(t), escrow }
  const open = ['PENDING', 'ACTIVE', 'DISPUTED'].includes(t.status) && ['FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'EXPIRED'].includes(escrow?.status ?? '')
  return !read.offer || read.offer.userId === viewerId || open ? read : { ...read, offer: { ...read.offer, paymentDetails: null } }
}
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T

// Any key logs in as the same demo participant, so history survives a login with another passphrase.
function registerPublicKey(publicKey: string): Participant {
  const p = findParticipant(ME)
  p.publicKey = publicKey
  save()
  return p
}

// ---------- escrow lifecycle (shared by the UI actions and the counterparty simulation) ----------

// Same Escrow -> Trade projection as the server (trade-repository.ts ESCROW_TO_TRADE_STATUS).
const TRADE_FOR: Partial<Record<Escrow['status'], Trade['status']>> = {
  FUNDS_LOCKED: 'ACTIVE', PAYMENT_PENDING: 'ACTIVE', DISPUTED: 'DISPUTED', COMPLETED: 'COMPLETED', SPLIT: 'COMPLETED', REFUNDED: 'CANCELLED',
}
// Same ruling -> Escrow status as the server (dispute.service.ts SETTLED_STATUS).
const SETTLED_STATUS: Record<DisputeRuling, Escrow['status']> = { RELEASE: 'COMPLETED', REFUND: 'REFUNDED', SPLIT: 'SPLIT' }

function setEscrowStatus(e: Escrow, status: Escrow['status'], patch: Partial<Escrow> = {}) {
  Object.assign(e, patch, { status, updatedAt: now() })
  const t = findTrade(e.tradeId)
  const next = TRADE_FOR[status]
  if (next && next !== t.status) {
    // Same rule as reputation.service.ts: +2 per completed trade.
    if (next === 'COMPLETED') for (const id of [t.buyerId, t.sellerId]) { const p = findParticipant(id); p.totalTrades += 1; p.reputationScore += 2 }
    Object.assign(t, { status: next, updatedAt: now() })
    if (next === 'COMPLETED') t.completedAt = now()
    if (next === 'CANCELLED') t.cancelledAt = now()
  }
  save()
  return clone(e)
}

function createEscrow(tradeId: string, actorId: string): Escrow {
  const t = findTrade(tradeId)
  // Same refusal as the node with ESCROW_CREATE_SELLER_ONLY enforced (CTO D7).
  if (actorId !== t.sellerId) throw new SailsError('Somente o vendedor cria o escrow', 'ESCROW_CREATE_SELLER_ONLY', 403)
  if (t.escrowId) return clone(findEscrow(t.escrowId))
  if (t.status !== 'PENDING') throw new Error(`Não é possível criar escrow com o trade em ${t.status}`)
  const e = mockEscrow(t, 'CREATED', now())
  state.escrows.push(e)
  Object.assign(t, { escrowId: e.id, status: 'ACTIVE', updatedAt: now() })
  save()
  return clone(e)
}

function step(escrowId: string, actorId: string, action: 'lock' | 'markPaymentSent' | 'release'): Escrow {
  const e = findEscrow(escrowId)
  const t = findTrade(e.tradeId)
  const rule = { lock: ['CREATED', t.sellerId], markPaymentSent: ['FUNDS_LOCKED', t.buyerId], release: ['PAYMENT_PENDING', t.sellerId] }[action]
  if (e.status !== rule[0]) throw new Error(`Ação recusada: o escrow está em ${e.status} (modo demonstração)`)
  if (actorId !== rule[1]) throw new Error('Ação recusada: não é a sua vez (modo demonstração)')
  if (action === 'lock') {
    return setEscrowStatus(e, 'FUNDS_LOCKED', { lockedAt: now(), fundedAmount: e.lockedAmount, expiresAt: new Date(Date.now() + e.timelockHours * 3_600_000).toISOString() })
  }
  if (action === 'markPaymentSent') return setEscrowStatus(e, 'PAYMENT_PENDING')
  // Same rule as the real server (M8-R2): release pays the buyer's own registered address.
  if (!state.payoutAddresses.some((a) => a.participantId === t.buyerId && a.asset === t.asset)) {
    throw new Error('O comprador ainda não registrou um endereço de recebimento para este ativo.')
  }
  return setEscrowStatus(e, 'COMPLETED', { releasedAt: now() })
}

// ---------- dispute lifecycle (same status transitions as dispute.service.ts) ----------

/**
 * Demo-only contest rules per dispute (fictional): the real ones live on the backend and no route exposes them
 * yet (LOOSE_WIRES.disputeAppealView). `windowHours` is a fictional deadline counted from the decision; the
 * real contract has none today (appealDeadlineAt is always null, gap G1). Every other demo dispute, one opened
 * during the demo included, gets the same fictional 48 h window, so any demo ruling can be contested.
 */
const DEMO_APPEAL_RULES: Record<string, { supported: boolean; windowHours: number | null }> = {
  '4a8f2d60-demo-h5-dispute': { supported: false, windowHours: null },
  '6f3b9a27-demo-h6-dispute': { supported: true, windowHours: 48 },
  '3c7d1e58-demo-h7-dispute': { supported: true, windowHours: 48 },
  '0b9e4f72-demo-h8-dispute': { supported: true, windowHours: 48 },
}

/** The DisputeAppealView the proposed endpoint would return for `viewer`, read by lib/demoMarkers.ts only. */
function demoAppealViewFor(d: Dispute, viewer: string): DisputeAppealView | undefined {
  const rules = DEMO_APPEAL_RULES[d.id] ?? { supported: true, windowHours: 48 }
  const party = isParty(findTrade(d.tradeId), viewer)
  const deadline = rules.windowHours && d.resolvedAt ? new Date(Date.parse(d.resolvedAt) + rules.windowHours * 3_600_000).toISOString() : null
  const appealStatus: DisputeAppealView['appealStatus'] = !rules.supported ? 'not_available'
    : d.status === 'APPEALED' ? 'submitted'
    : d.status === 'RESOLVED' && d.appealRound > 0 ? 'resolved'
    : d.status === 'RESOLVED' ? (deadline && Date.parse(deadline) < Date.now() ? 'expired' : 'open')
    : 'not_available'
  return {
    disputeId: d.id, appealSupported: rules.supported, appealStatus,
    appealDeadlineAt: appealStatus === 'open' ? deadline : null,
    canCurrentUserAppeal: appealStatus === 'open' && party,
    decisionFinalAt: null,
  }
}

/** The dispute (already a clone) for `viewer`, carrying the demo view as a demo-only field guarded by demoMarkers. */
function withDemoAppealView(d: Dispute, viewer: string): Dispute {
  const view = demoAppealViewFor(d, viewer)
  return view ? Object.assign(d, { demoAppealView: view }) : d
}

function touch(d: Dispute, patch: Partial<Dispute>) {
  Object.assign(d, patch, { updatedAt: now() })
  save()
  return clone(d)
}

function addEvidence(d: Dispute, submittedBy: string, descriptor: { type: string; uri?: string; note?: string }) {
  if (d.status !== 'OPENED' && d.status !== 'EVIDENCE_SUBMITTED') throw new Error(`A disputa não aceita evidências no status ${d.status}`)
  return touch(d, { evidence: [...d.evidence, { ...descriptor, submittedBy, submittedAt: now() } satisfies Evidence], status: 'EVIDENCE_SUBMITTED' })
}

function autoPropose(d: Dispute) {
  return touch(d, {
    status: 'AUTO_PROPOSED', autoResolutionRecommendation: 'SPLIT', autoResolutionConfidence: 0.58,
    autoResolutionReasoning: DEMO_SUGGESTION, autoResolutionDeadline: daysAhead(1),
  })
}

function applyRuling(d: Dispute, ruling: DisputeRuling) {
  if (d.status === 'RESOLVED') throw new Error('Esta disputa já foi resolvida')
  const updated = touch(d, { status: 'RESOLVED', ruling, resolvedAt: now() })
  const loser = loserOf({ ruling }, findTrade(d.tradeId))
  if (loser) findParticipant(loser).reputationScore -= 5
  setEscrowStatus(findEscrow(d.escrowId), SETTLED_STATUS[ruling], { releasedAt: now() })
  return updated
}

// ---------- counterparty / arbiter simulation (DemoPanel) ----------

export interface DemoTradeView {
  role: 'buyer' | 'seller' | 'none' | 'signed-out'
  escrowStatus: Escrow['status'] | null
  /** What the other side (counterparty or arbiter) would do next, or null when nothing is pending. */
  nextCounterpartyStep: string | null
}

function disputeStep(d: Dispute, t: Trade, viewer: string) {
  const other = viewer === t.buyerId ? t.sellerId : t.buyerId
  if (d.status === 'OPENED') {
    return { label: 'Contraparte envia uma evidência', run: () => addEvidence(d, other, { type: 'text', note: 'Minha versão dos fatos (exemplo fictício).' }) }
  }
  if (d.status === 'EVIDENCE_SUBMITTED' && !d.autoResolutionRecommendation) {
    return { label: 'Sistema propõe uma sugestão automática (exemplo)', run: () => autoPropose(d) }
  }
  if (d.status === 'RESOLVED') return null
  return d.status === 'APPEALED'
    ? { label: 'Painel de apelação decide (exemplo: liberar ao comprador)', run: () => applyRuling(d, 'RELEASE') }
    : { label: 'Árbitro decide a disputa (exemplo: dividir entre as partes)', run: () => applyRuling(d, 'SPLIT') }
}

// The seller's refund round on the demo MULTISIG escrow (initiateRefund): the buyer is the one missing signature.
const refundRound = (e: Escrow | undefined) => {
  const tx = e ? state.pendingTxs?.[e.id] as EscrowPendingTransaction | undefined : undefined
  return tx?.kind === 'refund' ? tx : undefined
}

function counterpartyStep(t: Trade, e: Escrow | undefined, viewer: string) {
  const buyerView = viewer === t.buyerId
  const d = e?.disputes?.[0]
  if (d) return disputeStep(d, t, viewer)
  if (e && !buyerView && refundRound(e)) {
    return {
      label: 'Comprador assina a devolução',
      run: () => {
        delete state.pendingTxs![e.id]
        return setEscrowStatus(e, 'REFUNDED', { releasedAt: now(), txReleaseId: 'ab'.repeat(32) })
      },
      frame: true,
    }
  }
  if (t.status === 'COMPLETED' || t.status === 'CANCELLED') return null
  if (!e) return buyerView ? { label: 'Vendedor cria o escrow', run: () => createEscrow(t.id, t.sellerId) } : null
  // `frame`: the real server broadcasts ESCROW_STATUS_UPDATE for these (chat.routes.ts).
  if (e.status === 'CREATED' && buyerView) return { label: 'Vendedor bloqueia os fundos', run: () => step(e.id, t.sellerId, 'lock'), frame: true }
  if (e.status === 'FUNDS_LOCKED' && !buyerView) return { label: 'Comprador marca o pagamento como enviado', run: () => step(e.id, t.buyerId, 'markPaymentSent'), frame: true }
  if (e.status === 'PAYMENT_PENDING' && buyerView) return { label: 'Vendedor libera os fundos', run: () => step(e.id, t.sellerId, 'release'), frame: true }
  return null
}

export function viewTrade(tradeId: string): DemoTradeView | null {
  const t = state.trades.find((x) => x.id === tradeId)
  if (!t) return null
  const e = t.escrowId ? state.escrows.find((x) => x.id === t.escrowId) : undefined
  const escrowStatus = e?.status ?? null
  if (!currentId) return { role: 'signed-out', escrowStatus, nextCounterpartyStep: null }
  if (!isParty(t, currentId)) return { role: 'none', escrowStatus, nextCounterpartyStep: null }
  return { role: currentId === t.buyerId ? 'buyer' : 'seller', escrowStatus, nextCounterpartyStep: counterpartyStep(t, e, currentId)?.label ?? null }
}

// Open chat channels' onEvent handlers, per trade, so a simulated step can push the same frame the real server would.
const frameListeners = new Map<string, Set<(frame: { type: string; payload: unknown }) => void>>()

/**
 * Performs the other side's next permitted step; throws with a readable message when it cannot.
 * `live`: an ESCROW_STATUS_UPDATE frame reached the open trade page (it refetches by itself);
 * otherwise the caller reloads the page state.
 */
export function simulateCounterparty(tradeId: string): { label: string; live: boolean } {
  const t = findTrade(tradeId)
  const viewer = needMe()
  const next = counterpartyStep(t, t.escrowId ? findEscrow(t.escrowId) : undefined, viewer)
  if (!next) throw new Error('Não há ação pendente da outra parte agora.')
  const e = next.run()
  const listeners = 'frame' in next && next.frame ? frameListeners.get(tradeId) : undefined
  listeners?.forEach((h) => h({ type: 'ESCROW_STATUS_UPDATE', payload: { tradeId, escrowId: (e as Escrow).id } }))
  return { label: next.label, live: !!listeners?.size }
}

/** The demo user's first active offer (newest first), or null when signed out or none is active. */
export function firstActiveOwnOffer(): string | null {
  if (!currentId) return null
  return [...state.offers].reverse().find((o) => o.userId === currentId && o.status === 'ACTIVE')?.id ?? null
}

/** Demo: a fictional counterparty opens a trade on one of the demo user's active offers (seller or buyer journey again). */
export function simulateIncomingTrade(offerId: string): string {
  const me = needMe()
  const o = state.offers.find((x) => x.id === offerId && x.userId === me)
  if (!o) throw notFound('Oferta', true)
  if (o.status !== 'ACTIVE') throw new Error('Só uma oferta ativa recebe negociações (modo demonstração).')
  const other = 'demo-0c33' // Bob
  const [buyerId, sellerId] = o.side === 'SELL' ? [other, me] : [me, other]
  const t = seedTrade(crypto.randomUUID(), o, buyerId, sellerId, o.minAmount, now(), 'PENDING')
  state.trades.push(t)
  state.messages.push({ id: crypto.randomUUID(), tradeId: t.id, senderId: other, content: 'Olá! Abri esta negociação na sua oferta (exemplo).', msgType: 'TEXT', readAt: null, createdAt: now() })
  save()
  return t.id
}

// Payment method picked before the next openp2p.trade() (demo only; the real trade-create has no such field).
let stagedMethod: string | null = null

// ---------- Sails Agent (deterministic stand-ins; no model is consulted) ----------

function parseGoal(goal: string) {
  const g = goal.toLowerCase()
  const numbers = (goal.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'))
  return {
    asset: /usdt|tether|d[oó]lar/.test(g) ? 'USDT_TRC20' : /liquid/.test(g) ? 'LIQUID_BTC' : 'BTC',
    side: /vend|sell/.test(g) ? 'SELL' as const : 'BUY' as const,
    minValue: numbers[0] ?? '100',
    maxValue: numbers[numbers.length - 1] ?? '1000',
    // Offers are priced in USD (discover() returns priceUsd only), so USD unless the goal names reais.
    currency: /\bbrl\b|r\$|reais|real\b/.test(g) ? 'BRL' : 'USD',
    fiatMethod: /\bted\b/.test(g) ? 'TED' : /transfer/.test(g) ? 'BANK_TRANSFER' : 'PIX',
  }
}

// Same matching as the server's liquidity.service.ts proposeForIntent(), over the demo offers.
function proposeForIntent(intent: Intent<TradeIntentPayload>, amount: string): { proposal: TradeProposal | null; counterProposal: CounterProposal | null } {
  const { asset, side, minPriceUsd, maxPriceUsd, minReputationScore, minReputationRating } = intent.payload
  // UX-048: the score threshold wins over the deprecated alias (same number, never rescaled).
  const minScore = minReputationScore ?? minReputationRating
  const counterSide = side === 'BUY' ? 'SELL' : 'BUY'
  const reputation = (o: Offer) => findParticipant(o.userId).reputationScore
  const sorted = state.offers
    // shortcut: own offers are skipped (openp2p.trade() would refuse them anyway); the real server does not filter them here.
    .filter((o) => o.status === 'ACTIVE' && o.asset === asset && o.side === counterSide && o.userId !== intent.participantId)
    .sort((x, y) => (counterSide === 'SELL' ? 1 : -1) * (Number(x.priceUsd) - Number(y.priceUsd)))
  const amountNum = Number(amount)
  const passesAmountAndReputation = (o: Offer) =>
    (minScore === undefined || (reputation(o) !== undefined && reputation(o) >= minScore)) && amountNum >= Number(o.minAmount) && amountNum <= Number(o.maxAmount)
  const passesPrice = (o: Offer) =>
    !(minPriceUsd !== undefined && Number(o.priceUsd) < Number(minPriceUsd)) && !(maxPriceUsd !== undefined && Number(o.priceUsd) > Number(maxPriceUsd))

  const match = sorted.find((o) => passesAmountAndReputation(o) && passesPrice(o))
  if (match) {
    return { proposal: { offerId: match.id, priceUsd: match.priceUsd, amount, traderReputation: reputation(match), paymentMethods: [match.paymentMethod] }, counterProposal: null }
  }
  const bound = side === 'BUY' ? maxPriceUsd : minPriceUsd
  if (bound === undefined) return { proposal: null, counterProposal: null }
  const nearMiss = sorted.find((o) => passesAmountAndReputation(o) && (side === 'BUY' ? Number(o.priceUsd) > Number(bound) : Number(o.priceUsd) < Number(bound)))
  if (!nearMiss) return { proposal: null, counterProposal: null }
  return {
    proposal: null,
    counterProposal: {
      referenceOfferId: nearMiss.id, listedPriceUsd: nearMiss.priceUsd, suggestedPriceUsd: bound,
      reasoning: `Sugestão de exemplo do modo demonstração: a oferta mais próxima está listada a ${nearMiss.priceUsd}, fora do seu limite (${bound}). ` +
        'Isto é só uma sugestão: não cria nem altera nenhuma oferta, e negociar com ela usa o preço listado dela.',
    },
  }
}

// ---------- install ----------

function rejectAll(target: object, keep: string[] = []) {
  const record = target as Record<string, unknown>
  for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(target))) {
    if (name === 'constructor' || keep.includes(name) || typeof record[name] !== 'function') continue
    record[name] = () => Promise.reject(new Error(UNAVAILABLE))
  }
}

// Demo state lives in this module and the patches live on the sailsClient
// instance: a hot update of either would leave them out of sync (and the
// real client hitting the network), so reload the page instead.
function reloadOnRelevantHotUpdate() {
  import.meta.hot?.on('vite:beforeUpdate', (payload) => {
    if (payload.updates.some((u) => /\/src\/demo\/|\/lib\/sailsClient|sails-sdk/.test(u.path))) window.location.reload()
  })
}

export function installDemoBackend() {
  load()
  shadowLocalStorage()
  reloadOnRelevantHotUpdate()
  const c = sailsClient
  const intents = (c as unknown as { intents: object }).intents

  // Anything not implemented below fails loudly instead of hitting the network.
  for (const mod of [c.identity, c.reputation, c.liquidity, c.openp2p, c.peers, c.capabilities, c.arbitration, c.paymentAccounts, c.proof, c.agents, intents]) rejectAll(mod)
  // resolveDisputeWithWallet() stays real: it signs with the user's own key, then calls the fake getDispute()/resolveDispute().
  rejectAll(c.settlement, ['resolveDisputeWithWallet'])
  rejectAll(c, ['setSessionToken', 'setOnSessionExpired', 'getSessionToken', 'requireWallet'])

  Object.assign(c.identity, {
    async create(keypair) {
      const p = registerPublicKey(hex(keypair!.publicKey))
      return { participant: clone(p), keypair: keypair! }
    },
    async authenticate(keypair) {
      currentId = registerPublicKey(hex(keypair.publicKey)).id
      const sessionToken = `demo-session-${currentId}`
      c.setSessionToken(sessionToken)
      return { participantId: currentId, sessionToken }
    },
    async me() { return clone(findParticipant(needMe())) },
    async get(id) {
      const { publicKey, displayName, peerId, verified } = findParticipant(id)
      return { id, publicKey, displayName, peerId, verified }
    },
  } satisfies Partial<typeof c.identity>)

  const setToken = c.setSessionToken.bind(c)
  c.setSessionToken = (token) => {
    if (token === null) {
      currentId = null
    }
    setToken(token)
  }
  setDemoHooks({
    simulateIncomingTrade: async (offerId) => simulateIncomingTrade(offerId),
    stageTradePaymentMethod(method) { stagedMethod = method },
  })

  Object.assign(c.capabilities, { async ensureCanonicalGrants() { return [] } } satisfies Partial<typeof c.capabilities>)
  Object.assign(c.reputation, {
    async get(id) { return reputationOf(findParticipant(id)) },
    // Same checks and messages as reputation.service.ts rate(): parties only, rated = the other party, one per rater per trade.
    async rate({ tradeId, ratedId, score, comment }) {
      const me = needMe()
      if (!Number.isInteger(score) || score < 1 || score > 5) throw new SailsValidationError(`score must be between 1 and 5, got ${score}`)
      const t = state.trades.find((x) => x.id === tradeId)
      if (!t) throw new SailsNotFoundError(`Trade not found: ${tradeId}`)
      if (me !== t.buyerId && me !== t.sellerId) throw new SailsForbiddenError(`${me} is not a party to trade ${tradeId}`)
      const expected = me === t.buyerId ? t.sellerId : t.buyerId
      if (ratedId !== expected) throw new SailsValidationError(`ratedId must be the other party to trade ${tradeId} (expected ${expected})`)
      const ratings = (state.ratings ??= [])
      if (ratings.some((r) => r.tradeId === tradeId && r.raterId === me)) throw new SailsValidationError(`${me} has already rated trade ${tradeId}`)
      const event = { tradeId, raterId: me, ratedId, score, comment, createdAt: now() }
      ratings.push(event)
      save()
      return clone(event)
    },
    async vouchFor(voucheeId) {
      const me = findParticipant(needMe())
      findParticipant(voucheeId)
      if (voucheeId === me.id) throw new Error('Você não pode avalizar a si mesmo')
      if (me.totalTrades < 3 || me.reputationScore <= 0) throw new Error('Para avalizar alguém, você precisa de pelo menos 3 trades concluídos e reputação positiva.')
      if (state.vouches.some((v) => v.voucherId === me.id && v.voucheeId === voucheeId && !v.burnedAt)) throw new Error('Você já avalizou esta pessoa')
      const v: Vouch = { id: crypto.randomUUID(), voucherId: me.id, voucheeId, createdAt: now(), burnedAt: null }
      state.vouches.push(v)
      save()
      return clone(v)
    },
  } satisfies Partial<typeof c.reputation>)
  Object.assign(c.agents, {
    async generateTradeIntent(goal) { needMe(); return parseGoal(goal) },
    async assessIntentRisk() {
      const out: IntentRiskAssessment & DemoNoModelMarker = { risk: 'low', recommendation: 'proceed', reasoning: 'Exemplo do modo demonstração — nenhum modelo foi consultado.', modelConsulted: false }
      return out
    },
  } satisfies Partial<typeof c.agents>)
  Object.assign(intents, {
    async createIntent(type, payload, agentId) {
      const intent: Intent<TradeIntentPayload> = {
        id: crypto.randomUUID(), type, version: '1.0', participantId: needMe(), agentId, moduleId: 'open-p2p',
        payload, status: 'CREATED', createdAt: now(), updatedAt: now(), metadata: {},
      }
      state.intents.push(intent)
      save()
      return clone(intent)
    },
    async proposeTradeOutcome(intentId, amount) {
      const intent = state.intents.find((x) => x.id === intentId && x.participantId === needMe())
      if (!intent) throw notFound('Intenção', true)
      return proposeForIntent(intent, amount)
    },
    async proposeTrade(intentId, amount) {
      const intent = state.intents.find((x) => x.id === intentId && x.participantId === needMe())
      if (!intent) throw notFound('Intenção', true)
      return proposeForIntent(intent, amount).proposal
    },
  } satisfies Partial<Pick<typeof c, 'createIntent' | 'proposeTradeOutcome' | 'proposeTrade'>>)

  Object.assign(c.liquidity, {
    async discover({ asset, side, limit = 50, offset = 0 }) {
      const all = state.offers.filter((o) => o.status === 'ACTIVE' && (!asset || o.asset === asset) && (!side || o.side === side))
      const offers = all.slice(offset, offset + limit).map((o) => ({
        id: o.id, source: 'internal', asset: o.asset, side: o.side, priceUsd: o.priceUsd, minAmount: o.minAmount,
        maxAmount: o.maxAmount, paymentMethods: [o.paymentMethod], demoPaymentMethods: o.demoPaymentMethods, traderReputation: findParticipant(o.userId).reputationScore,
        // LOOSE_WIRES preview: the real route does not return these yet (realOffers.ts SummaryWithMaker).
        traderDisplayName: findParticipant(o.userId).displayName, traderTotalTrades: findParticipant(o.userId).totalTrades,
        traderDisputeCount: findParticipant(o.userId).disputeCount,
        demoRatings: DEMO_TRADER_EXTRAS[o.userId]?.demoRatings,
      }))
      return { offers, sources: ['internal'], total: all.length, hasMore: offset + limit < all.length }
    },
    async getOffer(id) {
      const o = state.offers.find((x) => x.id === id)
      if (!o) throw notFound('Oferta', true)
      const p = findParticipant(o.userId)
      const { userId: _u, paymentDetails: _d, ...rest } = o
      const detail: PublicOfferDetail = {
        ...rest,
        seller: { id: p.id, publicKey: p.publicKey, displayName: p.displayName, peerId: p.peerId, verified: p.verified, reputationScore: p.reputationScore, totalTrades: p.totalTrades, disputeRate: reputationOf(p).disputeRate, ...demoDisputeStats(p), ...DEMO_TRADER_EXTRAS[p.id] },
      }
      return detail
    },
    async publish(input) {
      // PublishOffer adds `demoPaymentMethods` only in demo mode; the real SDK input has no such field.
      const methods = (input as { demoPaymentMethods?: Offer['paymentMethod'][] }).demoPaymentMethods
      const o: DemoOffer = {
        id: crypto.randomUUID(), userId: needMe(), asset: input.asset, side: input.side, priceUsd: input.priceUsd,
        priceBrl: input.priceBrl ?? null, minAmount: input.minAmount, maxAmount: input.maxAmount, paymentMethod: input.paymentMethod,
        paymentDetails: input.paymentDetails ?? null, status: 'ACTIVE', network: input.network ?? null,
        description: input.description ?? null, createdAt: now(), updatedAt: now(),
        ...(methods?.length ? { demoPaymentMethods: methods.slice(0, MAX_PAYMENT_METHODS) } : {}),
      }
      state.offers.push(o)
      save()
      return clone(o)
    },
    async getMyOffers() { const me = needMe(); return clone(state.offers.filter((o) => o.userId === me)) },
    async updateStatus(id, status) {
      const o = state.offers.find((x) => x.id === id && x.userId === needMe())
      if (!o) throw notFound('Oferta', true)
      Object.assign(o, { status, updatedAt: now() })
      save()
      return clone(o)
    },
  } satisfies Partial<typeof c.liquidity>)

  Object.assign(c.openp2p, {
    async trade(offerId, amount) {
      const me = needMe()
      const o = state.offers.find((x) => x.id === offerId)
      if (!o) throw notFound('Oferta', true)
      if (o.userId === me) throw new Error('Você não pode negociar com sua própria oferta')
      if (Number(amount) < Number(o.minAmount) || Number(amount) > Number(o.maxAmount)) throw new Error(`Quantidade fora dos limites da oferta (${o.minAmount}–${o.maxAmount})`)
      const [buyerId, sellerId] = o.side === 'SELL' ? [me, o.userId] : [o.userId, me]
      const method = stagedMethod && [o.paymentMethod, ...(o.demoPaymentMethods ?? [])].includes(stagedMethod as Offer['paymentMethod']) ? stagedMethod : null
      stagedMethod = null
      const t: Trade = { ...seedTrade(crypto.randomUUID(), o, buyerId, sellerId, amount, now(), 'PENDING'), ...(method ? { demoPaymentMethod: method } : {}) }
      state.trades.push(t)
      save()
      return clone(t)
    },
    async getTrades(pagination) {
      const me = needMe()
      const mine = state.trades.filter((t) => isParty(t, me)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const offset = pagination?.offset ?? 0, limit = pagination?.limit ?? 10
      return { trades: clone(mine.slice(offset, offset + limit).map(tradeWithOffer)), total: mine.length, hasMore: offset + limit < mine.length }
    },
    async getTrade(id) {
      if (id === REFRESH_TRADE_ID) return new Promise<Trade>(() => {}) // never settles; see DemoControls' refresh
      const t = findTrade(id)
      // Same as the real route: trade parties only (an assigned arbiter reads the escrow/dispute, not the trade).
      if (!isParty(t, needMe())) throw notFound('Trade')
      return clone(tradeAsReadBy(t, needMe()))
    },
    // Same rules as trade.service.ts updateStatus: parties only, from PENDING/ACTIVE, refused once an escrow governs the trade.
    async updateTradeStatus(id, status) {
      const t = findTrade(id)
      if (!isParty(t, needMe())) throw notFound('Trade')
      const allowed = t.status === 'PENDING' ? ['ACTIVE', 'CANCELLED'] : t.status === 'ACTIVE' ? ['CANCELLED'] : []
      if (!allowed.includes(status) || t.escrowId) throw new Error('Esta negociação não pode mais ser alterada manualmente (exemplo).')
      Object.assign(t, { status, updatedAt: now() }, status === 'CANCELLED' ? { cancelledAt: now() } : {})
      save()
      return clone(tradeAsReadBy(t, needMe()))
    },
    async getMessages(tradeId) {
      const items = clone(state.messages.filter((m) => m.tradeId === tradeId))
      return { items, total: items.length, hasMore: false, nextOffset: null }
    },
    // Local echo only: there is no counterparty on the other end in demo mode.
    chat(tradeId) {
      const handlers: ((m: ChatMessageEvent) => void)[] = []
      const eventHandlers: ((frame: { type: string; payload: unknown }) => void)[] = []
      const channel = {
        onMessage: (h: (m: ChatMessageEvent) => void) => { handlers.push(h) },
        onEvent: (h: (frame: { type: string; payload: unknown }) => void) => {
          if (!frameListeners.has(tradeId)) frameListeners.set(tradeId, new Set())
          frameListeners.get(tradeId)!.add(h)
          eventHandlers.push(h)
        },
        // Nothing connects in demo mode: the chat is open from the start.
        onConnectionStateChange: (h: (state: 'open') => void) => { h('open') },
        leave: () => {},
        close: () => { eventHandlers.forEach((h) => frameListeners.get(tradeId)?.delete(h)) },
        send: ({ content, msgType = 'TEXT' }: { content: string; msgType?: string }) => {
          const push = (senderId: string, text: string, type: string) => {
            const m: Message = { id: crypto.randomUUID(), tradeId, senderId, content: text, msgType: type, readAt: null, createdAt: now() }
            state.messages.push(m)
            save()
            handlers.forEach((h) => h({ messageId: m.id, tradeId, senderId, content: text, msgType: type, timestamp: m.createdAt }))
          }
          const me = needMe()
          push(me, content, msgType)
          // A canned counterparty reply about 2 s later, marked as an example (there is nobody on the other end).
          const t = state.trades.find((x) => x.id === tradeId)
          const other = t && isParty(t, me) ? (me === t.buyerId ? t.sellerId : t.buyerId) : null
          if (other) setTimeout(() => { if (handlers.length) push(other, 'Recebido, obrigado! (resposta automática de exemplo da demonstração)', 'TEXT') }, 2000)
        },
      }
      return channel as unknown as WebSocketChannel
    },
  } satisfies Partial<typeof c.openp2p>)

  Object.assign(c.settlement, {
    // Always MOCK: no real SettlementProvider, no deposit address, no signatures.
    async create(input) { return createEscrow(input.tradeId, needMe()) },
    async get(id) {
      const me = needMe()
      const e = findEscrow(id)
      // Trade parties and the dispute's assigned arbiter, like the real route.
      if (!isParty(findTrade(e.tradeId), me) && !(e.disputes ?? []).some((d) => d.arbiterId === me)) throw notFound('Escrow')
      const out = clone(e)
      out.disputes = out.disputes?.map((d) => withDemoAppealView(d, me))
      return out
    },
    async lock(id) { return step(id, needMe(), 'lock') },
    // The demo MULTISIG escrow: the participant key is accepted (never used: nothing is signed here).
    async submitKey(escrowId) { return { escrow: clone(findEscrow(escrowId)), buyerKeySubmitted: true, sellerKeySubmitted: true } },
    // "Cancelar e devolver": the seller starts the refund round; only the buyer's signature is missing (fictional round).
    async initiateRefund(id) {
      const me = needMe()
      const e = findEscrow(id)
      const t = findTrade(e.tradeId)
      if (me !== t.sellerId) throw new SailsForbiddenError('Somente o vendedor pode iniciar a devolução (modo demonstração)')
      if (e.type !== 'MULTISIG' || !['FUNDS_LOCKED', 'PAYMENT_PENDING'].includes(e.status)) throw new SailsValidationError(`Não é possível iniciar a devolução com o escrow em ${e.status} (modo demonstração)`)
      if (state.pendingTxs?.[id]) throw new SailsValidationError('Já existe uma rodada de assinaturas para este escrow (modo demonstração)')
      const tx: EscrowPendingTransaction = {
        id: crypto.randomUUID(), escrowId: id, kind: 'refund', toAddress: 'tb1q-exemplo-devolucao-vendedor', minerFeeSats: 300,
        unsignedPsbtBase64: 'ZGVtbw==', requiredSigners: [t.buyerId], signedBy: [], triggeredBy: me, createdAt: now(),
      }
      ;(state.pendingTxs ??= {})[id] = tx
      save()
      return clone(tx)
    },
    // The seller may retire the round they started (same preconditions as the real route, simplified).
    async cancelPendingTransaction(id, txId) {
      const e = findEscrow(id)
      if (needMe() !== findTrade(e.tradeId).sellerId) throw new SailsForbiddenError('Somente o vendedor pode cancelar a rodada (modo demonstração)')
      const tx = state.pendingTxs?.[id] as EscrowPendingTransaction | undefined
      if (!tx || tx.id !== txId) return { outcome: 'GONE' as const, pendingTransactionId: txId }
      delete state.pendingTxs![id]
      save()
      return { outcome: 'CANCELLED' as const, pendingTransactionId: txId }
    },
    async markPaymentSent(id) { return step(id, needMe(), 'markPaymentSent') },
    async release(id) { return step(id, needMe(), 'release') },
    // MOCK escrows have no signing round: the real "nothing pending" answer is a 404.
    async getPendingTransaction(id) {
      const fixture = state.pendingTxs?.[id]
      if (fixture) return clone(fixture) as Awaited<ReturnType<typeof sailsClient.settlement.getPendingTransaction>>
      throw notFound('Transação pendente', true)
    },
    async dispute(id, reason, initialEvidence) {
      const me = needMe()
      const e = findEscrow(id)
      if (!isParty(findTrade(e.tradeId), me)) throw notFound('Escrow')
      if (!['CREATED', 'FUNDS_LOCKED', 'PAYMENT_PENDING', 'EXPIRED'].includes(e.status)) throw new Error(`Não é possível abrir disputa com o escrow em ${e.status}`)
      const d = newDispute(e.tradeId, id, me, JUDGE, reason, now(), { evidence: initialEvidence ?? [] })
      const t = findTrade(e.tradeId)
      for (const pid of [t.buyerId, t.sellerId]) findParticipant(pid).disputeCount += 1
      setEscrowStatus(e, 'DISPUTED', { disputes: [d] })
      return clone(d)
    },
    async initiateExpiryRecovery(id) {
      const e = findEscrow(id)
      if (e.status !== 'EXPIRED' || findTrade(e.tradeId).sellerId !== needMe()) throw new SailsValidationError('A recuperação por prazo é do vendedor, com o escrow vencido (modo demonstração)')
      return this.dispute!(id, 'Prazo do escrow vencido (exemplo fictício).')
    },
    async listDisputes(pagination) {
      const me = needMe()
      const mine = allDisputes().filter((d) => d.arbiterId === me).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const offset = pagination?.offset ?? 0, limit = pagination?.limit ?? 50
      return { disputes: clone(mine.slice(offset, offset + limit)), total: mine.length, hasMore: offset + limit < mine.length }
    },
    async getDispute(id) {
      const me = needMe()
      const d = findDispute(id)
      if (d.arbiterId !== me && !isParty(findTrade(d.tradeId), me)) throw notFound('Disputa', true)
      return clone(d)
    },
    // Reached through the real resolveDisputeWithWallet(), which signs the authority decision with the user's own key.
    // shortcut: the signature is required but not cryptographically verified here (the real server verifies it).
    async resolveDispute(id, ruling, _releaseTo, _refundTo, splitBuyerBps, authoritySignature, authorityIssuedAt) {
      const d = findDispute(id)
      if (d.arbiterId !== needMe()) throw new Error('Somente o árbitro atribuído pode decidir esta disputa')
      if (!authoritySignature || !authorityIssuedAt) throw new Error('Decisão sem assinatura do árbitro')
      if (ruling === 'SPLIT' && splitBuyerBps === undefined) throw new Error('SPLIT requer splitBuyerBps')
      return applyRuling(d, ruling)
    },
    async submitDisputeEvidence(id, descriptor) {
      const d = findDispute(id)
      return addEvidence(d, requireParty(d), descriptor)
    },
    async contestAutoResolution(id) {
      const d = findDispute(id)
      requireParty(d)
      if (d.status !== 'AUTO_PROPOSED') throw new SailsValidationError(`Não há sugestão automática pendente para contestar (status: ${d.status})`)
      if (d.autoResolutionDeadline && Date.parse(d.autoResolutionDeadline) < Date.now()) throw new SailsValidationError('O prazo para contestar já terminou')
      // Like the real claim: a contest clears the recommendation and the deadline.
      return touch(d, { status: 'EVIDENCE_SUBMITTED', autoResolutionRecommendation: null, autoResolutionConfidence: null, autoResolutionReasoning: null, autoResolutionDeadline: null })
    },
    async appealDispute(id) {
      const d = findDispute(id)
      requireParty(d)
      if (d.status !== 'RESOLVED') throw new SailsValidationError(`Só uma disputa com decisão registrada pode ser contestada (status: ${d.status})`)
      // Same refusal as the real route when the rules do not allow it (Day 0 rails, trusted-list mode).
      if (demoAppealViewFor(d, needMe())?.canCurrentUserAppeal !== true) throw new SailsValidationError('A contestação desta decisão não está disponível neste trade (modo demonstração)')
      // A contested decision is not final: its -5 is taken back until the new decision.
      const loser = loserOf(d, findTrade(d.tradeId))
      if (loser) findParticipant(loser).reputationScore += 5
      const dispute = touch(d, {
        status: 'APPEALED', appealRound: d.appealRound + 1, previousRuling: d.ruling, previousArbiterId: d.arbiterId,
        arbiterId: APPEAL_PANEL, ruling: null, resolvedAt: null,
      })
      // MOCK escrows charge no fee, so the informational appeal fee is zero.
      return { dispute: withDemoAppealView(dispute, needMe()), appealFeeRequired: '0.00000000' }
    },
    async getPayoutAddress(participantId, asset) {
      const a = state.payoutAddresses.find((x) => x.participantId === participantId && x.asset === asset)
      if (!a || participantId !== needMe()) throw notFound('Endereço de recebimento')
      return clone(a)
    },
    async setPayoutAddress({ asset, address }) {
      const participantId = needMe()
      state.payoutAddresses = state.payoutAddresses.filter((x) => !(x.participantId === participantId && x.asset === asset))
      state.payoutAddresses.push({ participantId, asset, address })
      save()
      return { id: `${participantId}-${asset}`, participantId, asset, address, createdAt: now(), updatedAt: now() }
    },
  } satisfies Partial<typeof c.settlement>)

  // Simulated counterparties need a payout address so "seller releases" works when the PM is the seller.
  for (const p of state.participants.filter((x) => x.id.startsWith('demo-0'))) {
    for (const asset of new Set(state.offers.map((o) => o.asset))) {
      if (!state.payoutAddresses.some((a) => a.participantId === p.id && a.asset === asset)) {
        state.payoutAddresses.push({ participantId: p.id, asset, address: `endereco-ficticio-${p.id}-${asset.toLowerCase()}` })
      }
    }
  }
  save()
}
