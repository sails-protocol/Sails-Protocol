/**
 * Shared server-side CapabilityGrant expiry semantics.
 *
 * ADR-004 defines expiresAt as an optional ISO-8601 timestamp. Absence means
 * no expiry; a present but malformed value must never grant indefinite
 * authority. Invalid persisted data is treated as expired, while registration
 * rejects it before persistence.
 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

function constraintsRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function hasMalformedCapabilityGrantExpiry(constraints: unknown): boolean {
  const record = constraintsRecord(constraints)
  if (record === null) return false
  if (Object.prototype.hasOwnProperty.call(record, 'expiresAt')) {
    const value = record.expiresAt
    return typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))
  }
  return false
}

export function isCapabilityGrantExpired(constraints: unknown, now: Date = new Date()): boolean {
  const record = constraintsRecord(constraints)
  if (record === null) return false
  if (hasMalformedCapabilityGrantExpiry(record)) return true
  if (!Object.prototype.hasOwnProperty.call(record, 'expiresAt')) return false
  return Date.parse(record.expiresAt as string) <= now.getTime()
}
