import { signRequestLine } from "../src/lib/signRequestExpiry"
import { depositKey, depositLine } from "../src/lib/depositDetected"
import { gen2View, type Gen2Steps } from "../src/lib/gen2Steps"

const now = new Date(2026, 11, 13, 20, 0, 0).getTime()

describe("signRequestLine (validity only when the node reports it)", () => {
  it("shows nothing without a validity", () => {
    expect(signRequestLine(null, now, "pt-BR")).toBeNull()
    expect(signRequestLine(undefined, now, "pt-BR")).toBeNull()
    expect(signRequestLine("not a date", now, "pt-BR")).toBeNull()
  })
  it("same day: local time without seconds, no date", () => {
    const line = signRequestLine(new Date(2026, 11, 13, 20, 28, 40).toISOString(), now, "pt-BR")!
    expect(line).toBe("O pedido de assinatura vale até 20:28.")
    expect(signRequestLine(new Date(2026, 11, 13, 20, 28, 40).toISOString(), now, "pt-BR", true, true)).toBe("Falta a assinatura da outra parte. O pedido de assinatura vale até 20:28.")
  })
  it("another day: includes the date", () => {
    const line = signRequestLine(new Date(2026, 11, 14, 8, 5, 0).toISOString(), now, "pt-BR")!
    expect(line).toBe("O pedido de assinatura vale até 14/12 às 08:05.")
    expect(signRequestLine(new Date(2026, 11, 14, 8, 5, 0).toISOString(), now, "pt-BR", true, true)).toBe("Falta a assinatura da outra parte. O pedido de assinatura vale até 14/12 às 08:05.")
  })
  it("expired: says only that the request expired", () => {
    expect(signRequestLine(new Date(2026, 11, 13, 19, 0, 0).toISOString(), now, "pt-BR")).toBe("O pedido de assinatura expirou.")
  })
})

describe("deposit line, one per state", () => {
  it("a failed read is never 'no deposit'; a deposit already bound or seen keeps its own line", () => {
    expect(depositKey("none", undefined, true)).toBe("escrow.gen2.checkUnavailable")
    expect(depositKey("none", "detected", true)).toBe("escrow.gen2.deposit.detected")
    expect(depositKey("confirmed", undefined, true)).toBe("escrow.gen2.deposit.confirmed")
    expect(depositKey("none", undefined, false)).toBe("escrow.gen2.deposit.none")
  })
  it("no deposit", () => expect(depositLine("none", undefined)).toBe("Nenhum depósito visto na rede ainda."))
  it("detected: the approved text, never registered/held/confirmed", () => {
    expect(depositLine("none", "detected")).toBe("Depósito detectado. Aguardando confirmação na rede Bitcoin.")
    expect(depositLine("none", "detected")).not.toMatch(/registrad|retid|confirmado/i)
  })
  it("confirmed, not yet bound", () => expect(depositKey("none", "confirmed")).toBe("escrow.gen2.deposit.confirmed"))
  it("bound: the bound state wins over the observed one", () => {
    expect(depositKey("seen", "detected")).toBe("escrow.gen2.deposit.seen")
    expect(depositKey("confirmed", "detected")).toBe("escrow.gen2.deposit.confirmed")
  })
})

describe("bound deposit that loses confirmations (reorg)", () => {
  const base = { policyReady: true, funded: { txid: "aa", vout: 0 }, spend: null, roles: [] } as unknown as Gen2Steps
  const at = (confirmations: number | null) => gen2View({ ...base, depositChain: { confirmations, required: 3 } } as Gen2Steps, "BUYER", null, 0).deposit
  it("the label follows the node's count: confirmed, then back to seen when it falls", () => {
    expect(at(3)).toBe("confirmed")
    expect(at(0)).toBe("seen")
    expect(at(2)).toBe("seen")
  })
  it("a null count (explorer failed or the tx vanished) is neutral, never 'seen' nor 'confirmed'", () => expect(at(null)).toBe("unknown"))
})

import { depositMismatchLine } from "../src/lib/depositDetected"
describe("deposit mismatch line (seen vs expected, approved quantity format)", () => {
  it("shows both values, sats below 0.0001 BTC", () => {
    expect(depositMismatchLine({ expectedSats: "5000", seenSats: ["4900"] }, "pt-BR")).toBe("Foi confirmado um depósito de 4.900 sats neste endereço, diferente do combinado (5.000 sats). O registro não está disponível.")
  })
  it("larger values in BTC; several seen outputs are all listed", () => {
    const line = depositMismatchLine({ expectedSats: "100000", seenSats: ["99000", "1000"] }, "pt-BR")!
    expect(line).toContain("0,00099000 BTC, 1.000 sats")
    expect(line).toContain("(0,00100000 BTC)")
  })
  it("nothing for null, empty or malformed", () => {
    expect(depositMismatchLine(null, "pt-BR")).toBeNull()
    expect(depositMismatchLine({ expectedSats: "5000", seenSats: [] }, "pt-BR")).toBeNull()
    expect(depositMismatchLine({ expectedSats: "x", seenSats: ["1"] }, "pt-BR")).toBeNull()
  })
})

describe("never says the other party is missing while my own signature is not registered", () => {
  it("otherPartyMissing alone is ignored", () => {
    expect(signRequestLine(new Date(2026, 11, 13, 20, 28, 0).toISOString(), now, "pt-BR", true, false)).toBe("O pedido de assinatura vale até 20:28.")
  })
})

describe("another day / another year", () => {
  it("another year adds the year", () => {
    expect(signRequestLine(new Date(2027, 0, 2, 9, 3, 0).toISOString(), now, "pt-BR")).toBe("O pedido de assinatura vale até 02/01/2027 às 09:03.")
  })
})
