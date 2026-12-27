/**
 * Real Sails chat is a WebSocket protocol (chat.routes.ts's
 * `GET /v1/openp2p/chat`, real events: JOIN_TRADE/SEND_MESSAGE/USER_ONLINE/
 * USER_OFFLINE/...) that relays through the OpenP2P/Pears path. This
 * component itself is presentational only — Trade.tsx owns the real
 * `WebSocketChannel` (`@satsails/p2p-trading-sdk`'s `openp2p.chat()`) and passes down
 * `messages`/`counterpartyOnline` already derived from it; nothing here
 * is mocked as of 2026-08-02 (this header used to say otherwise — stale,
 * fixed — see Trade.tsx's own `channel.onEvent()` wiring for presence and
 * `channel.onMessage()` for messages).
 *
 * Image/video attach was removed (Lote B): it created a local
 * `URL.createObjectURL(file)` blob that never left this browser tab, so
 * the counterparty never saw it. What a real "send image/video via Pears" would need, concretely:
 * (1) `Message.msgType` on the real backend is already a free String
 * (prisma/schema.prisma) so `IMAGE`/`VIDEO` need no migration; (2) an
 * actual upload/storage step first — `Message.content` is Postgres text,
 * not a place for a raw binary blob, and chat.routes.ts's SEND_MESSAGE
 * schema (`content: z.string()`) has no size ceiling suited to a video;
 * (3) the WS->Pears relay in that same route only ever forwards a plain
 * text `content` inside a `MESSAGE_EXCHANGED` event — carrying a media
 * reference through `PearNode.sendToPeer()` is structurally possible
 * (its payload is arbitrary JSON, sealed with libsodium in
 * `payload-crypto.ts`) but no one has wired that event shape yet. None
 * of that exists today, so this is UI-only, not a claim any of it works
 * end-to-end.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { Message } from '../../types'
import { ChatMessage } from './ChatMessage'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { InfoTooltip } from '../ui/InfoTooltip'
import { t } from '../../i18n'
import { Lock, LockOpen } from 'lucide-react'

import { addPending, canResend, ECHO_WAIT_MS, mineIds, onConnection, onEchoTimeout, onMine, type Pending } from '../../lib/chatPending'

interface Props {
  /** The trade is still open: the fixed line about staying in this chat shows above the message box. */
  keepHere?: boolean
  messages: Message[]
  /** The saved history of this trade was read at least once: until then nothing says which messages are older than the one being sent. */
  historyRead: boolean
  currentUserId?: string
  // true only when the message really went out; on false the text stays in the box.
  onSend: (content: string) => boolean
  // Live state of the chat connection. Sending is off unless 'open': a message must never vanish silently.
  connection: 'connecting' | 'open' | 'failed'
  onRetry: () => void
  // Opt-in end-to-end encryption (@satsails/p2p-trading-sdk's encryptChatMessage/
  // decryptChatMessage) — see Trade.tsx's own comment for the full wiring.
  encryptionEnabled: boolean
  onToggleEncryption: (enabled: boolean) => void
  // False while the counterparty's public key / this user's own keypair
  // hasn't loaded yet — the toggle is disabled rather than silently
  // failing to encrypt if flipped on too early.
  encryptionAvailable: boolean
  // Real presence (2026-08-02) — see Trade.tsx's own comment on
  // counterpartyOnline. null = no USER_ONLINE/USER_OFFLINE frame observed
  // yet this session, not a guess either way.
  counterpartyName?: string
  counterpartyOnline?: boolean | null
}

export function ChatWindow({
  messages, historyRead, currentUserId, onSend, connection, onRetry,
  encryptionEnabled, onToggleEncryption, encryptionAvailable,
  counterpartyName, counterpartyOnline, keepHere,
}: Props) {
  const [input, setInput] = useState('')
  const endRef = useRef<HTMLDivElement>(null)
  const switchId = useId()
  // Real bug found live: onSend/handleSend below are fully synchronous
  // (Trade.tsx's own handleSend just does a WebSocket .send(), no await),
  // so a plain `if (!input.trim())` guard doesn't help against holding or
  // mashing Enter — key-repeat can fire multiple keydown events faster
  // than React re-renders and clears `input`, sending the same message
  // several times. A ref-based lock is synchronous and doesn't depend on
  // render timing, unlike a second piece of state would.
  const sendingRef = useRef(false)
  const [pending, setPending] = useState<Pending[]>([])
  const keyRef = useRef(0)
  const lastMineRef = useRef<ReadonlySet<string> | null>(null)
  const historyReadRef = useRef(historyRead)

  // A new message from me confirms the pending one with the same text, never another. The first saved history only records what is there: it can
  // bring an older message with the same text, which is no proof that the waiting one arrived.
  useEffect(() => {
    const previous = historyRead === historyReadRef.current ? lastMineRef.current : null
    historyReadRef.current = historyRead
    lastMineRef.current = mineIds(messages, currentUserId)
    setPending((p) => onMine(p, previous, messages, currentUserId))
  }, [messages, historyRead, currentUserId])

  // The connection dropped: whatever was still waiting for its echo is unconfirmed, never silently lost.
  useEffect(() => {
    setPending((p) => onConnection(p, connection))
  }, [connection])

  const track = (content: string, key: number) => {
    window.setTimeout(() => setPending((p) => onEchoTimeout(p, key)), ECHO_WAIT_MS)
    setPending((p) => addPending(p, content, key))
  }
  const resend = (item: Pending) => {
    if (!canResend(connection)) return
    if (onSend(item.content)) track(item.content, item.key)
  }

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, pending.length])

  const handleSend = () => {
    if (!input.trim() || sendingRef.current || connection !== 'open') return
    sendingRef.current = true
    const text = input.trim()
    if (onSend(text)) { setInput(''); track(text, ++keyRef.current) }
    queueMicrotask(() => { sendingRef.current = false })
  }

  return (
    <Card className="flex flex-col h-[520px] lg:h-full lg:min-h-[22rem] overflow-hidden">
      <div className="px-4 py-2 border-b border-brand-border">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold text-brand-text">{t('trade.chat.title')}</span>
          <span
            className={`text-xs flex items-center gap-1 shrink-0 ${
              counterpartyOnline === null ? 'text-brand-text-muted' : counterpartyOnline ? 'text-brand-success-fg' : 'text-brand-text-muted'
            }`}
            title={
              counterpartyOnline === null
                ? t('trade.chat.presenceUnknownTitle')
                : counterpartyOnline
                  ? (counterpartyName != null ? t('trade.chat.inChatNamed', { name: counterpartyName }) : t('trade.chat.inChatAnon'))
                  : (counterpartyName != null ? t('trade.chat.notInChatNamed', { name: counterpartyName }) : t('trade.chat.notInChatAnon'))
            }
          >
            <span className={`w-1.5 h-1.5 rounded-full ${counterpartyOnline ? 'bg-brand-success' : 'bg-brand-text-muted/50'}`} />
            <span>
              {counterpartyOnline === null ? t('trade.chat.presenceUnknown') : t(counterpartyOnline ? 'trade.chat.online' : 'trade.chat.offline', { name: counterpartyName ?? t('trade.parties.counterparty') })}
            </span>
          </span>
        </div>
        {/* The label states what is true now; the switch is the action. */}
        <div className="flex items-center gap-1.5 text-xs text-brand-text-secondary">
          {encryptionEnabled ? <Lock className="size-icon-xs shrink-0" aria-hidden="true" /> : <LockOpen className="size-icon-xs shrink-0" aria-hidden="true" />}
          <span>{t(encryptionEnabled ? 'trade.chat.encrypted' : 'trade.chat.notEncrypted')}</span>
          <InfoTooltip text={t('trade.chat.encryptionHelp')} />
          <label htmlFor={switchId} className="flex min-h-11 cursor-pointer items-center gap-1.5 pl-1">
            <span className={encryptionEnabled ? 'sr-only' : ''}>{t('trade.chat.enable')}</span>
            <Switch
              id={switchId}
              checked={encryptionEnabled}
              onCheckedChange={onToggleEncryption}
              disabled={!encryptionAvailable && !encryptionEnabled}
              aria-label={t('trade.chat.encryptionSwitch')}
            />
          </label>
        </div>
      </div>

      {/* Focusable and named: Safari keyboard users scroll the history with the arrow keys. */}
      <div role="log" aria-label={t('trade.chat.title')} tabIndex={0} className="flex-1 overflow-y-auto p-4 flex flex-col gap-2 focus-visible:-outline-offset-2">
        {messages.length === 0 && (
          <p className="m-auto text-sm text-brand-text-secondary">{t('trade.chat.empty')}</p>
        )}
        {messages.map((m) => (
          <ChatMessage key={m.id} message={m} isMine={m.senderId === currentUserId} />
        ))}
        {pending.map((x) => (
          <div key={x.key} className="self-end max-w-[85%] rounded-md border border-brand-border px-3 py-2 text-sm text-brand-text-secondary">
            <p className="[overflow-wrap:anywhere]">{x.content}</p>
            {x.state === 'sending' ? <p role="status" className="text-xs">{t('trade.chat.sending')}</p> : (
              <div role="alert" className="text-xs">
                <p>{t('trade.chat.unconfirmed')}</p>
                <Button type="button" variant="secondary" onClick={() => resend(x)} disabled={!canResend(connection)} className="mt-1 min-h-11">{t('trade.chat.resend')}</Button>
              </div>
            )}
          </div>
        ))}
        <div ref={endRef} />
      </div>

      {connection === 'connecting' && (
        <p role="status" className="border-t border-brand-border px-4 py-2 text-sm text-brand-text-secondary">{t('trade.chat.connecting')}</p>
      )}
      {connection === 'failed' && (
        <div role="alert" className="border-t border-brand-border px-4 py-2 text-sm text-brand-text">
          <p>{t('trade.chat.failed')}</p>
          <Button type="button" variant="secondary" onClick={onRetry} className="mt-2 min-h-11">{t('trade.chat.retry')}</Button>
        </div>
      )}
      {keepHere && <p className="border-t border-brand-border px-4 py-2 text-xs text-brand-text-secondary">{t('trade.chat.keepHere')}</p>}
      <div className="border-t border-brand-border p-3 flex gap-2">
        <Input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleSend()}
          placeholder={t(encryptionEnabled ? 'trade.chat.placeholderEncrypted' : 'trade.chat.placeholder')}
          aria-label={t('trade.chat.messageLabel')}
          className="flex-1 min-h-11"
        />
        {/* Tonal: the trade step action is the screen's one solid primary. */}
        <Button variant="secondary" onClick={handleSend} disabled={connection !== 'open'} className="min-h-11 px-4 text-sm">
          {t('trade.chat.send')}
        </Button>
      </div>
    </Card>
  )
}
