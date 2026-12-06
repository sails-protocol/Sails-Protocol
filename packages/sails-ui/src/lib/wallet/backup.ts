/** Seed backup: encrypted in the browser with a passphrase (PBKDF2 + AES-GCM). The seed never leaves the device in clear. */
const enc = new TextEncoder()
const b64 = (u8: Uint8Array) => btoa(String.fromCharCode(...u8))
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

async function key(pass: string, salt: Uint8Array) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt as BufferSource, iterations: 210000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function encryptBackup(secret: string, pass: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(pass, salt), enc.encode(secret)))
  return [b64(salt), b64(iv), b64(ct)].join('.')
}

/** Throws on a wrong passphrase or a damaged backup (AES-GCM authenticates). */
export async function decryptBackup(blob: string, pass: string): Promise<string> {
  const [s, i, c] = blob.trim().split('.')
  if (!s || !i || !c) throw new Error('backup format')
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(i) as BufferSource }, await key(pass, unb64(s)), unb64(c) as BufferSource)
  return new TextDecoder().decode(pt)
}
