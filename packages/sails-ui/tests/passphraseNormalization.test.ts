import { decryptBytes, deriveKeyFromPassphrase, deriveKeyWithSalt, encryptBytes, openWithPassphrase } from '../src/lib/keyEncryption'

const store = new Map<string, string>()
Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } })

const nfc = "senha-ção".normalize('NFC')
const nfd = nfc.normalize('NFD')
const data = new Uint8Array([1, 2, 3])
const salt = () => Uint8Array.from(Buffer.from([...store.values()][0], 'hex'))
const open = (sealed: string) => async (k: CryptoKey) => {
  const r = await decryptBytes(k, sealed)
  if (!r.ok) throw new Error(r.reason)
  return Array.from(r.bytes)
}

describe("the device passphrase", () => {
  it("gives the same key however the accents were typed", async () => {
    const sealed = await encryptBytes(await deriveKeyFromPassphrase(nfc), data)
    await expect(openWithPassphrase(nfd, open(sealed))).resolves.toMatchObject({ value: [1, 2, 3] })
  })
  it("still opens a key sealed with the unnormalized form, and refuses a wrong one", async () => {
    await deriveKeyFromPassphrase(nfc)
    const sealed = await encryptBytes(await deriveKeyWithSalt(nfd, salt()), data)
    await expect(openWithPassphrase(nfd, open(sealed))).resolves.toMatchObject({ value: [1, 2, 3] })
    await expect(openWithPassphrase("outra-senha", open(sealed))).rejects.toThrow()
  })
})
