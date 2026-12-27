import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterSuccessfulRead, gen2View, type Gen2Steps } from '../src/lib/gen2Steps'
import { t } from '../src/i18n'

const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
const WARN = t('escrow.gen2.checkUnavailable')

describe('the "could not check" notice leaves when a read works again', () => {
  it('a read that works takes the notice away', () => {
    expect(afterSuccessfulRead(WARN, WARN)).toBeNull()
  })

  it("an action's own error is not erased by a read, and no message stays none", () => {
    expect(afterSuccessfulRead(t('trade.toast.actionFailed'), WARN)).toBe(t('trade.toast.actionFailed'))
    expect(afterSuccessfulRead(null, WARN)).toBeNull()
  })

  it('failure shows it, the next good read (button or background) removes it, an action error survives a background read', () => {
    let message: string | null = null
    const failRead = () => { message = WARN }
    const goodRead = () => { message = afterSuccessfulRead(message, WARN) }
    failRead(); expect(message).toBe(WARN)
    goodRead(); expect(message).toBeNull()
    message = t('trade.toast.actionFailed'); goodRead(); expect(message).toBe(t('trade.toast.actionFailed'))
  })

  it('both the Atualizar read (refresh) and the background poll call it', () => {
    // One read for every path: the only place that puts the node's steps on screen, and it takes the notice away.
    // (`setSteps(null)` only takes away what was read before an answer from the signer).
    expect(panel.match(/setSteps\((?!null\))/g)).toHaveLength(1)
    expect(panel.match(/setSteps\(null\)/g)).toHaveLength(1)
    const read = panel.slice(panel.indexOf('const read = useCallback('), panel.indexOf('const refresh = useCallback('))
    expect(read).toContain('const fresh = await sailsClient.settlement.getSteps(escrowId)')
    expect(read.split('\n').find((l) => l.includes('setSteps(fresh)'))).toContain("afterSuccessfulRead(m, t('escrow.gen2.checkUnavailable'))")
    expect(panel).toContain('try { await read() } catch { if (!quiet)')
    expect(panel).toContain('startPolling(read, {')
  })
})

describe('no second "could not check" line next to the spend notice', () => {
  const funded = { txid: 'a', vout: 0 }
  const steps = (spend: Gen2Steps['spend']): Gen2Steps => ({
    policyReady: true, funded, spend, status: 'PAYMENT_PENDING', depositChain: { confirmations: null, required: 3 },
    roles: [{ role: 'SELLER', next: 'wait-for-confirmations' }],
  } as Gen2Steps)

  it('a stored spend the node could not read shows its own text and not the generic line', () => {
    const v = gen2View(steps({ txid: 'r', seen: false, unavailable: true } as Gen2Steps['spend']), 'SELLER', null, 0)
    expect(v.release).toBe('unavailable')
    expect(v.chainCheckUnavailable).toBe(false)
  })

  it('an open escrow that is not a release (FUNDS_LOCKED, DISPUTED) with an unreadable spend shows the spend text and not the generic line', () => {
    for (const status of ['FUNDS_LOCKED', 'DISPUTED']) {
      const v = gen2View({ ...steps({ txid: 'r', seen: false, unavailable: true } as Gen2Steps['spend']), status } as Gen2Steps, 'SELLER', null, 0)
      expect([v.release, v.otherSpend, v.chainCheckUnavailable]).toEqual(['none', 'unavailable', false])
    }
  })

  it('a closed escrow (refunded or split) with an unreadable spend shows no spend text, so the generic line stays', () => {
    for (const status of ['REFUNDED', 'SPLIT']) {
      const v = gen2View({ ...steps({ txid: 'r', seen: false, unavailable: true } as Gen2Steps['spend']), status } as Gen2Steps, 'SELLER', null, 0)
      expect([v.release, v.otherSpend, v.chainCheckUnavailable]).toEqual(['none', 'none', true])
    }
  })

  it('without a stored spend the generic line stays, and a recorded (readable) spend keeps it', () => {
    expect(gen2View(steps(null), 'SELLER', null, 0).chainCheckUnavailable).toBe(true)
    const v = gen2View(steps({ txid: 'r', seen: false } as Gen2Steps['spend']), 'SELLER', null, 0)
    expect([v.release, v.chainCheckUnavailable]).toEqual(['recorded', true])
  })
})
