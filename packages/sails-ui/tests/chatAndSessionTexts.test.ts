import { CATALOGS } from "../src/i18n/catalog"

const pt = (k: string): string => String((CATALOGS as any)["pt-BR"][k])

describe("chat, session and node texts (pt-BR, exact)", () => {
  it("unconfirmed chat message says the send could not be confirmed, never that it failed", () => {
    expect(pt("trade.chat.unconfirmed")).toBe("Não foi possível confirmar o envio. Se você enviar de novo, a outra parte pode receber a mensagem duas vezes.")
    expect(pt("trade.chat.unconfirmed")).not.toMatch(/falhou/i)
    expect((CATALOGS as any)["pt-BR"]["trade.chat.resendWarning"]).toBeUndefined()
  })
  it("node errors do not ask for a new login", () => {
    expect(pt("shell.errors.nodeUnreachable")).toBe("Não foi possível conectar ao nó Sails. Tente de novo.")
    expect(pt("shell.errors.authRejected")).toBe("Não foi possível validar sua sessão.")
    expect(pt("shell.errors.authRejected")).not.toMatch(/login|entrar|senha/i)
  })
  it("another-key notice does not name the account or say the key was erased", () => {
    expect(pt("auth.unlock.otherKey")).toBe("A chave guardada neste aparelho pertence a outra conta. Voltamos à tela inicial.")
    expect(pt("auth.unlock.otherKey")).not.toMatch(/apag|exclu|removid/i)
  })
  it("chat connection failure is its own short text, no server word", () => {
    expect(pt("trade.chat.failed")).toBe("Não foi possível conectar ao chat.")
    expect(pt("commitment.chat.failed")).toBe("Não foi possível conectar ao chat.")
    expect(pt("shell.errors.nodeUnreachable")).not.toMatch(/servidor/i)
  })
})
