import { readFileSync } from 'fs'
import { join } from 'path'
import { chatSendMode } from '../src/lib/tradeMessages'
import { CATALOGS } from '../src/i18n/catalog'

const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
const win = readFileSync(join(__dirname, '../src/components/chat/ChatWindow.tsx'), 'utf8')

describe("chatSendMode: encryption that is on but cannot be applied never falls back to plaintext", () => {
  it("sends plain when encryption is off, encrypted when on with keys, and blocks when on without keys", () => {
    expect(chatSendMode(false, false)).toBe('plain')
    expect(chatSendMode(false, true)).toBe('plain')
    expect(chatSendMode(true, true)).toBe('encrypted')
    expect(chatSendMode(true, false)).toBe('blocked')
  })

  it("the page blocks the send and keeps the draft instead of sending plaintext", () => {
    expect(page).toContain("chatSendMode(encryptionEnabled, !!keypair && !!counterpartyPublicKeyHex)")
    expect(page).toMatch(/mode === 'blocked'[\s\S]{0,160}return false/)
    expect(win).toContain("if (onSend(text)) { setInput(''); track(text, ++keyRef.current) }")
    // With the key gone the switch must still be able to turn encryption OFF, or every send stays blocked.
    expect(win).toContain("disabled={!encryptionAvailable && !encryptionEnabled}")
  })

  it("the notice exists in the five languages and says the message was not sent", () => {
    for (const locale of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) {
      const txt = String(CATALOGS[locale]['trade.chat.keyMissing'])
      expect(txt.length).toBeGreaterThan(20)
      expect(txt).not.toMatch(/[0-9]/)
    }
  })
})
