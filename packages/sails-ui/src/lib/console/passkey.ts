/**
 * Native WebAuthn for the Console (no library). The server sends/accepts the JSON forms (SimpleWebAuthn shape), which
 * the browser parses and serialises itself. A passkey proves control of the Console account, never a wallet key.
 */
export function passkeySupported(): boolean {
  return typeof window !== 'undefined' && 'PublicKeyCredential' in window
    && typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function'
    && typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function'
}

export async function createPasskey(options: unknown): Promise<unknown> {
  const parsed = PublicKeyCredential.parseCreationOptionsFromJSON(options as PublicKeyCredentialCreationOptionsJSON)
  const credential = (await navigator.credentials.create({ publicKey: parsed })) as PublicKeyCredential | null
  if (!credential) throw new Error('passkey cancelled')
  return credential.toJSON()
}

export async function getPasskey(options: unknown): Promise<unknown> {
  const parsed = PublicKeyCredential.parseRequestOptionsFromJSON(options as PublicKeyCredentialRequestOptionsJSON)
  const credential = (await navigator.credentials.get({ publicKey: parsed })) as PublicKeyCredential | null
  if (!credential) throw new Error('passkey cancelled')
  return credential.toJSON()
}
