import { readFileSync } from 'fs'
import { join } from 'path'

// With the refund spend already stored the panel says nothing about a missing signature or a payment mark, for either side.
const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
const line = (src: string, needle: string) => src.split('\n').filter((l) => l.includes(needle))

describe("B1: the 'buyer has not marked the payment' lines are gone once the refund is stored", () => {
  it("the parties line (escrow.gen2.parties.no / noSelf) is guarded by !refundRecorded", () => {
    const l = line(panel, "'escrow.gen2.parties.noSelf'")
    expect(l).toHaveLength(1)
    expect(l[0]).toContain('!final && payment && !refundRecorded &&')
  })
  it("the seller's 'waiting for the payment mark' line (escrow.gen2.markPaid.waiting) is guarded too", () => {
    const l = line(panel, "'escrow.gen2.markPaid.waiting'")
    expect(l).toHaveLength(1)
    expect(l[0]).toContain('waitsForPayment(next, role) && !refundRecorded &&')
  })
  it("refundRecorded is the node's stored spend of locked funds", () => {
    expect(panel).toContain("const refundRecorded = !!steps && steps.status === 'FUNDS_LOCKED' && !!steps.spend")
  })
})

describe("the signature lines of the refund agreement follow the stored spend", () => {
  it("every agreement line is read through shownAgreement, which is 'none' once the refund is stored", () => {
    expect(panel).toContain("const shownAgreement = refundRecorded ? 'none' : agreement")
    for (const kind of ['offer', 'continue', 'decide', 'seller-signed', 'buyer-signed', 'dead']) {
      expect(panel).toContain(`shownAgreement === '${kind}'`)
      expect(panel).not.toContain(`{agreement === '${kind}'`) // no unguarded JSX reader left (the selection at the signer uses the raw agreement)
    }
  })
  it("the texts that were wrong with the spend stored are the ones behind those lines", () => {
    expect(line(panel, "'escrow.refund.sellerSigned'")[0]).toContain("shownAgreement === 'seller-signed'")
    expect(line(panel, "'escrow.refund.buyerSigned'")[0]).toContain("shownAgreement === 'buyer-signed'")
  })
})

describe("B2: the stored-refund flag is cleared when the page's escrow changes", () => {
  it("resets together with the pay gate", () => {
    expect(page).toContain("useEffect(() => { setGen2PayGate('loading'); setGen2RefundRecorded(false) }, [escrow?.id])")
  })
})
