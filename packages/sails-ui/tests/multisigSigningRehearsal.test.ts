// The rehearsal build: no HOLD, and only a deposit address that fully decodes as regtest passes the gate.
jest.mock('../src/lib/releaseProfile', () => jest.requireActual('../rehearsal/releaseProfile'))

import { assertMultisigSigningAllowed, MultisigSigningIntentError, multisigSigningHoldMessage } from '../src/lib/multisigSigningIntent'

const REGTEST = 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85'
const TESTNET = 'tb1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqaqh7jw'
const MAINNET = 'bc1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsq2gp3gp'

const refusal = (multisigAddr: string | null) => {
  try {
    assertMultisigSigningAllowed({ id: 'e1', multisigAddr })
  } catch (e) {
    return e as MultisigSigningIntentError
  }
  return null
}

describe('MULTISIG signing gate in the rehearsal profile', () => {
  it('allows a real regtest deposit address', () => {
    expect(refusal(REGTEST)).toBeNull()
  })

  it.each(['bcrt1qexample', REGTEST.slice(0, -1) + 'q', MAINNET, TESTNET, '', null])('refuses %p with the network message, not the HOLD one', (address) => {
    const error = refusal(address)
    expect(error).toBeInstanceOf(MultisigSigningIntentError)
    expect(error!.userMessage).not.toBe(multisigSigningHoldMessage())
    expect(error!.message).toContain('signs only on regtest')
  })
})
