// The rehearsal build: no HOLD, and only a regtest deposit address passes the gate.
jest.mock('../src/lib/releaseProfile', () => jest.requireActual('../rehearsal/releaseProfile'))

import { assertMultisigSigningAllowed, MultisigSigningIntentError } from '../src/lib/multisigSigningIntent'

describe('MULTISIG signing gate in the rehearsal profile', () => {
  it('allows a regtest deposit address', () => {
    expect(() => assertMultisigSigningAllowed({ id: 'e1', multisigAddr: 'bcrt1qexample' })).not.toThrow()
  })

  it.each(['bc1qexample', 'tb1qexample', '3Example', '', null])('refuses %p', (multisigAddr) => {
    expect(() => assertMultisigSigningAllowed({ id: 'e1', multisigAddr })).toThrow(MultisigSigningIntentError)
  })
})
