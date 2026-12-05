import { readFileSync } from 'fs'
import { join } from 'path'
import { MultisigSigningIntentError } from '../src/lib/multisigSigningIntent'
import { assertOwnDestination } from '../src/lib/signingDestination'
import { t } from '../src/i18n'

const MINE = 'tb1qmine'
const OTHER = 'tb1qother'
const SRC = join(__dirname, '..', 'src')
const codeOnly = (p: string) => readFileSync(join(SRC, p), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

const refusal = (fn: () => void): string => {
  try { fn() } catch (e) { if (e instanceof MultisigSigningIntentError) return e.userMessage; throw e }
  return ''
}

describe("STG-001-C B2: the party a round pays signs only against their own registered payout address", () => {
  it("lets the buyer sign a release that pays exactly their payout address", () => {
    expect(refusal(() => assertOwnDestination({ kind: 'release', toAddress: MINE }, { role: 'buyer', ownPayoutAddress: MINE }))).toBe('')
  })

  it("lets the seller sign a refund that pays exactly their payout address", () => {
    expect(refusal(() => assertOwnDestination({ kind: 'refund', toAddress: MINE }, { role: 'seller', ownPayoutAddress: MINE }))).toBe('')
  })

  it("refuses a release to another address for the buyer, and a refund to another address for the seller", () => {
    expect(refusal(() => assertOwnDestination({ kind: 'release', toAddress: OTHER }, { role: 'buyer', ownPayoutAddress: MINE }))).toBe(t('escrow.multisig.payoutMismatch'))
    expect(refusal(() => assertOwnDestination({ kind: 'refund', toAddress: OTHER }, { role: 'seller', ownPayoutAddress: MINE }))).toBe(t('escrow.multisig.payoutMismatch'))
  })

  it("refuses when the beneficiary has no payout address registered, or it could not be read", () => {
    expect(refusal(() => assertOwnDestination({ kind: 'release', toAddress: MINE }, { role: 'buyer', ownPayoutAddress: null }))).toBe(t('escrow.multisig.noOwnPayout'))
    expect(refusal(() => assertOwnDestination({ kind: 'refund', toAddress: MINE }, { role: 'seller', ownPayoutAddress: undefined }))).toBe(t('escrow.multisig.payoutUnknown'))
  })

  it("does not claim to verify the other party's address: the non-beneficiary is not refused by this check", () => {
    expect(refusal(() => assertOwnDestination({ kind: 'release', toAddress: OTHER }, { role: 'seller', ownPayoutAddress: MINE }))).toBe('')
    expect(refusal(() => assertOwnDestination({ kind: 'refund', toAddress: OTHER }, { role: 'buyer', ownPayoutAddress: null }))).toBe('')
  })

  it("runs on both signing paths: after the SDK check on the read-only path, and after the HOLD gate before the key is decrypted when signing", () => {
    const page = codeOnly('pages/Trade.tsx')
    const memo = page.slice(page.indexOf('const verification = useMemo'))
    expect(memo.indexOf('assertOwnDestination(')).toBeGreaterThan(memo.indexOf('checkMultisigPending('))
    expect(memo.indexOf('assertOwnDestination(')).toBeLessThan(memo.indexOf('const signingView'))
    const hook = codeOnly('hooks/useEscrowKey.ts')
    const signBody = hook.slice(hook.indexOf('const signVerifiedMultisigPending'))
    expect(signBody.indexOf('assertOwnDestination(')).toBeGreaterThan(signBody.indexOf('assertMultisigSigningAllowed('))
    expect(signBody.indexOf('assertOwnDestination(')).toBeLessThan(signBody.indexOf('loadOrCreateEscrowKeypair('))
  })
})
