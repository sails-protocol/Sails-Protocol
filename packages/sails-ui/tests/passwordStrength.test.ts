import { passwordStrength, tooShort } from '../src/lib/passwordStrength'

describe('browser password', () => {
  it('asks 8 characters only of a new one', () => {
    expect(tooShort('1234567', false)).toBe(true)
    expect(tooShort('12345678', false)).toBe(false)
    expect(tooShort('a', true)).toBe(false)
  })
  it('never reads length alone as strong', () => {
    expect(passwordStrength('12345678901234567890')).toBe('medium')
    expect(passwordStrength('Casa azul no mar 7')).toBe('strong')
    expect(passwordStrength('aaaaaaaa')).toBe('weak')
  })
})
