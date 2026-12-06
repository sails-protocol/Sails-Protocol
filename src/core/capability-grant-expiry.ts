/**
 * Shared server-side CapabilityGrant expiry semantics.
 *
 * ADR-004 defines expiresAt as an optional ISO-8601 timestamp. Absence means
 * no expiry; a present but malformed value must never grant indefinite
 * authority. Invalid persisted data is treated as expired, while registration
 * rejects it before persistence.
 */
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/i

function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (!daysInMonth || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return false
  if (match[9] !== undefined) {
    const offsetHour = Number(match[9])
    const offsetMinute = Number(match[10])
    if (offsetHour > 14 || (offsetHour === 14 && offsetMinute !== 0) || offsetMinute > 59) return false
  }
  return Number.isFinite(Date.parse(value))
}

export function hasMalformedCapabilityGrantExpiry(constraints: unknown): boolean {
  if (constraints === null || constraints === undefined) return false
  if (typeof constraints !== 'object' || Array.isArray(constraints)) return true
  const record = constraints as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return false
  const value = record.expiresAt
  return typeof value !== 'string' || !isValidIsoTimestamp(value)
}

export function isCapabilityGrantExpired(constraints: unknown, now: Date = new Date()): boolean {
  if (constraints === null || constraints === undefined) return false
  if (typeof constraints !== 'object' || Array.isArray(constraints)) return true
  const record = constraints as Record<string, unknown>
  if (hasMalformedCapabilityGrantExpiry(record)) return true
  if (!Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return false
  return Date.parse(record.expiresAt as string) <= now.getTime()
}
