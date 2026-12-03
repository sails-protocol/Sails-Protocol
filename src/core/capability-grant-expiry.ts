/**
 * Shared server-side CapabilityGrant expiry semantics.
 *
 * ADR-004 defines expiresAt as an optional ISO-8601 timestamp. Absence means
 * no expiry; a present but malformed value must never grant indefinite
 * authority. Invalid persisted data is treated as expired, while registration
 * rejects it before persistence.
 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

export function hasMalformedCapabilityGrantExpiry(constraints: unknown): boolean {
  if (constraints === null || constraints === undefined) return false
  if (typeof constraints !== 'object' || Array.isArray(constraints)) return true
  const record = constraints as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return false
  const value = record.expiresAt
  return typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))
}

export function isCapabilityGrantExpired(constraints: unknown, now: Date = new Date()): boolean {
  if (constraints === null || constraints === undefined) return false
  if (typeof constraints !== 'object' || Array.isArray(constraints)) return true
  const record = constraints as Record<string, unknown>
  if (hasMalformedCapabilityGrantExpiry(record)) return true
  if (!Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return false
  return Date.parse(record.expiresAt as string) <= now.getTime()
}
