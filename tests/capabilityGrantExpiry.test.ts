import { hasMalformedCapabilityGrantExpiry, isCapabilityGrantExpired } from '../src/core/capability-grant-expiry'

describe('CapabilityGrant expiry semantics (ADR-004)', () => {
  const now = new Date('2026-12-03T12:00:00.000Z')

  it('treats absent constraints or absent expiresAt as unbounded', () => {
    expect(hasMalformedCapabilityGrantExpiry(undefined)).toBe(false)
    expect(isCapabilityGrantExpired(undefined, now)).toBe(false)
    expect(isCapabilityGrantExpired({}, now)).toBe(false)
  })

  it('accepts the Sails-profile maximum numeric UTC offsets (+/-14:00 inclusive)', () => {
    expect(hasMalformedCapabilityGrantExpiry({ expiresAt: '2099-12-03T12:00:00+14:00' })).toBe(false)
    expect(hasMalformedCapabilityGrantExpiry({ expiresAt: '2099-12-03T12:00:00-14:00' })).toBe(false)
  })

  it('recognizes valid past and future ISO timestamps', () => {
    expect(isCapabilityGrantExpired({ expiresAt: '2026-12-03T11:59:59.000Z' }, now)).toBe(true)
    expect(isCapabilityGrantExpired({ expiresAt: '2026-12-03T12:00:01.000Z' }, now)).toBe(false)
    expect(hasMalformedCapabilityGrantExpiry({ expiresAt: '2026-12-03T12:00:01.000Z' })).toBe(false)
  })

  it.each([
    '2026-12-03T12:00:00+14:01',
    '2026-12-03T12:00:00-14:01',
    '2026-12-03T12:00:00+23:59',
    '2026-12-03T12:00:00-23:59',
    'not-a-date',
    '',
    '2026-02-30T00:00:00.000Z',
    '2026-12-03T25:00:00.000Z',
    '2026-12-03T12:00:00',
    '2099-12-03T12:00:00',
    '2099-12-03',
    '2099-12-03 12:00:00Z',
    '4070908800000',
    123,
    null,
  ])('treats malformed expiresAt %p as invalid and expired', (expiresAt) => {
    const constraints = { expiresAt }
    expect(hasMalformedCapabilityGrantExpiry(constraints)).toBe(true)
    expect(isCapabilityGrantExpired(constraints, now)).toBe(true)
  })

  it.each([false, 123, 'not-an-object', []])('fails closed for malformed constraints %p', (constraints) => {
    expect(hasMalformedCapabilityGrantExpiry(constraints)).toBe(true)
    expect(isCapabilityGrantExpired(constraints, now)).toBe(true)
  })
})
