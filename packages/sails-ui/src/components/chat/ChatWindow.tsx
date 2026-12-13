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

interface Props {
  messages: Message[]
  currentUserId?: string
  /** Returns false when nothing was sent: the draft stays in the box. */
  onSend: (content: string) => boolean | void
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
  messages, currentUserId, onSend,
  encryptionEnabled, onToggleEncryption, encryptionAvailable,
  counterpartyName, counterpartyOnline,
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

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length])

  const handleSend = () => {
    if (!input.trim() || sendingRef.current) return
    sendingRef.current = true
    if (onSend(input.trim()) === false) {
      sendingRef.current = false
      return
    }
    setInput('')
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
        <div ref={endRef} />
      </div>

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
        <Button variant="secondary" onClick={handleSend} className="min-h-11 px-4 text-sm">
          {t('trade.chat.send')}
        </Button>
      </div>
    </Card>
  )
}
