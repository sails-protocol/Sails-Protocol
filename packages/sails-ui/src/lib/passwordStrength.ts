export const MIN_PASSWORD = 8

/** A hint for the person, never a gate, computed here and kept nowhere. Length alone never reads as strong. */
export function passwordStrength(password: string): 'weak' | 'medium' | 'strong' {
  const chars = Array.from(password.normalize('NFC'))
  const distinct = new Set(chars).size
  const kinds = [/\p{Ll}/u, /\p{Lu}/u, /\p{N}/u, /[^\p{L}\p{N}]/u].filter((k) => k.test(password)).length
  if (distinct < 5 || (chars.length < 12 && kinds < 3)) return 'weak'
  return chars.length >= 12 && distinct >= 8 && kinds >= 3 ? 'strong' : 'medium'
}

/** Only a password being created is measured: an existing one must keep opening, whatever its length. */
export const tooShort = (password: string, isReturning: boolean) => !isReturning && Array.from(password.normalize('NFC')).length < MIN_PASSWORD
