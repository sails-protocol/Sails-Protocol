/**
 * The escrow signer page. Runs on its own origin or opened from a local file, talks to nobody: everything moves by files
 * or pasted text. DOM built with textContent only. Imports nothing from the Market.
 */
import { Gen2Signer, type Gen2Decision, type Gen2Review } from '../../../sails-sdk/src/modules/gen2-signer'
import type { EscrowSigningRequest, EscrowSigningResponse } from '../../../sails-sdk/src/modules/escrow-signing'
import type {
  Gen2DepositRecordPayloadV1, Gen2KeyProofPayloadV2, Gen2KeyRoundPayloadV3, Gen2PolicyConfirmationPayloadV1, Gen2ProofPayloadV1, Gen2SpendPayloadV1,
} from '../../../sails-sdk/src/modules/gen2-escrow-verifier'
import { cancelEscrowSigningRequest } from '../../../sails-sdk/src/modules/escrow-signing'
import { allowedReturn, returnToMarket } from './return'

type SpendRequest = EscrowSigningRequest<Gen2SpendPayloadV1>
type ProofRequest = EscrowSigningRequest<Gen2ProofPayloadV1>
/** Payload version 2: registers one key of an escrow that has no policy yet (no account key leaves this page). */
type KeyRegistrationRequest = EscrowSigningRequest<Gen2KeyProofPayloadV2>
const PROOFS = ['KEY_POSSESSION', 'PAYOUT_DESTINATION']
/** Requests that set an escrow up (no funds): a key round (payload version 3), the policy confirmation and the deposit record. */
const isSetup = (req: { operation?: unknown; payloadVersion?: unknown }) =>
  (req?.operation === 'KEY_POSSESSION' && req?.payloadVersion === 3) || req?.operation === 'POLICY_CONFIRMATION' || req?.operation === 'DEPOSIT_RECORD'
import { gen2EscrowFromPolicy, verifyGen2Policy, type Gen2Role } from '../../../sails-sdk/src/modules/gen2-escrow'
import { gen2RecoveryFile, gen2RecoveryFileV3, type Gen2SpendPath } from '../../../sails-sdk/src/modules/gen2-spend'
import {
  MIN_PASSWORD_LENGTH, encryptedRegistry, entropyFromPhrase, fingerprintOf, isSealed, loadFeeCap, loadSealed, newEntropy, open,
  phraseCheckPasses, phraseCheckPositions, phraseOf, seal, seedOf, storeFeeCap, storeSealed, type KeyValue, type SealedSecret,
} from './vault'
import { PATH, ROLE, T, btc } from './texts'
import { refusal } from './reasons'
import { ESCROW_SIGNER_NETWORKS, type EscrowSignerNetwork } from './environments'

declare const __ESCROW_SIGNER_NETWORK__: string | undefined
/** The network the build's environment fixed (environments.ts); none, or an unlisted one, and the page does not start. */
export function buildNetwork(n: unknown = typeof __ESCROW_SIGNER_NETWORK__ === 'string' ? __ESCROW_SIGNER_NETWORK__ : undefined): EscrowSignerNetwork {
  if (typeof n !== 'string' || !(ESCROW_SIGNER_NETWORKS as readonly string[]).includes(n)) throw new Error(`escrow signer: this build names no listed network (${String(n ?? 'none')})`)
  return n as EscrowSignerNetwork
}
declare const __ESCROW_SIGNER_VERSION__: string | undefined
const VERSION = typeof __ESCROW_SIGNER_VERSION__ === 'string' ? __ESCROW_SIGNER_VERSION__ : 'dev'
const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const PATHS_OF: Record<Gen2Role, Gen2SpendPath[]> = {
  BUYER: ['BILATERAL', 'BUYER_WITH_QUORUM'], SELLER: ['BILATERAL', 'SELLER_WITH_QUORUM'],
  ARBITER_1: ['BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM'], ARBITER_2: ['BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM'], ARBITER_3: ['BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM'],
}

type Child = Node | string | null | false | undefined
function h(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  for (const c of children) if (c) el.append(c)
  return el
}
const button = (text: string, onClick: () => void, kind = 'primary') => { const b = h('button', { type: 'button', class: kind }, text) as HTMLButtonElement; b.addEventListener('click', onClick); return b }
const input = (type = 'text', attrs: Record<string, string> = {}) => h('input', { type, autocomplete: 'off', spellcheck: 'false', ...attrs }) as HTMLInputElement
const area = (rows = 4) => h('textarea', { rows: String(rows), autocomplete: 'off', spellcheck: 'false' }) as HTMLTextAreaElement
const field = (label: string, control: HTMLElement) => h('label', {}, h('span', {}, label), control)
const errorLine = () => h('p', { class: 'error', role: 'alert' })
const fail = (line: HTMLElement, e: unknown) => { line.textContent = refusal(e) }

/**
 * A new screen can replace the previous one under the pointer, so a click aimed at the old screen could land on
 * "Assinar". The confirm button stays disabled for this long after it appears.
 */
export const CONFIRM_DELAY_MS = 700
export function armAfterDelay(b: { disabled: boolean }, schedule: (f: () => void, ms: number) => unknown = setTimeout): void {
  b.disabled = true
  schedule(() => { b.disabled = false }, CONFIRM_DELAY_MS)
}

function download(name: string, text: string, type = 'application/octet-stream') {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.getAttribute('href')!), 0)
}
const readFile = async (el: HTMLInputElement) => (el.files?.[0] ? el.files[0].text() : '')
const readFiles = async (el: HTMLInputElement) => Promise.all(Array.from(el.files ?? [], (f) => f.text()))
const nowText = () => new Date().toLocaleString('pt-BR')

/** IndexedDB key-value store of this origin. */
export function idbStore(name = 'sails-escrow-signer'): KeyValue {
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => req.result.createObjectStore('kv')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const run = <R>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest) => db.then((d) => new Promise<R>((resolve, reject) => {
    const r = f(d.transaction('kv', mode).objectStore('kv'))
    r.onsuccess = () => resolve(r.result as R)
    r.onerror = () => reject(r.error)
  }))
  return {
    get: (k) => run<string | undefined>('readonly', (s) => s.get(k)),
    put: (k, v) => run<void>('readwrite', (s) => s.put(v, k)),
    keys: async (prefix) => (await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys())).map(String).filter((k) => k.startsWith(prefix)),
  }
}

/** A request is answered only for the network fixed in this build (signet is never read as testnet, or the reverse). */
export function requestMatchesBuild(req: unknown, network: EscrowSignerNetwork): boolean {
  return (req as { network?: unknown } | null)?.network === network
}

export async function boot(root: HTMLElement, kv: KeyValue = idbStore(), pendingRequest: unknown = null): Promise<void> {
  const NETWORK = buildNetwork()
  let pending = pendingRequest
  const show = (...children: Child[]) => {
    root.replaceChildren(h('header', {}, h('strong', {}, T.brand), h('p', {}, T.header), h('p', { class: 'warning' }, T.testNetwork(NETWORK)), h('p', { class: 'note' }, T.version(VERSION))), h('main', {}, ...children))
    root.querySelector<HTMLElement>('h1')?.focus()
  }
  // Never inside another page (the host also sends frame-ancestors 'none'; this covers a missing header or a local file).
  if (window.top !== window.self) { root.replaceChildren(h('p', {}, T.framed)); return }

  // ---------------------------------------------------------------- setup: phrase first, file as the alternative
  const choosePassword = (entropy: Uint8Array, afterSeal: (s: SealedSecret) => void) => {
    const p1 = input('password', { autocomplete: 'new-password' }), p2 = input('password', { autocomplete: 'new-password' }), err = errorLine()
    show(h('h1', { tabindex: '-1' }, T.passwordTitle), h('p', {}, T.passwordText), field(T.password, p1), field(T.passwordAgain, p2), err,
      button(T.continue, async () => {
        if (Array.from(p1.value.normalize('NFC')).length < MIN_PASSWORD_LENGTH) { err.textContent = T.passwordShort; return }
        if (p1.value !== p2.value) { err.textContent = T.passwordMismatch; return }
        try { const s = await seal(entropy, p1.value); await storeSealed(kv, s); afterSeal(s) } catch (e) { fail(err, e) }
      }))
  }

  const createNew = () => {
    const entropy = newEntropy()
    const words = phraseOf(entropy)
    show(h('h1', { tabindex: '-1' }, T.phraseTitle), h('p', {}, T.phraseText),
      h('ol', { class: 'phrase' }, ...words.map((w) => h('li', {}, w))),
      button(T.phraseWritten, () => checkPhrase(entropy)), button(T.back, start, 'secondary'))
  }
  // Backup test before first use (phrase route): three words typed back from paper.
  const checkPhrase = (entropy: Uint8Array) => {
    const positions = phraseCheckPositions()
    const inputs = positions.map(() => input())
    const err = errorLine()
    show(h('h1', { tabindex: '-1' }, T.checkTitle), h('p', {}, T.checkText), ...positions.map((p, i) => field(T.wordN(p + 1), inputs[i]!)), err,
      button(T.continue, () => {
        const answers = Object.fromEntries(positions.map((p, i) => [p, inputs[i]!.value]))
        if (!phraseCheckPasses(entropy, answers)) { err.textContent = T.checkFailed; return }
        choosePassword(entropy, () => unlocked(entropy))
      }), button(T.back, () => createNew(), 'secondary'))
  }

  const restoreWithPhrase = () => {
    const text = area(4), err = errorLine()
    show(h('h1', { tabindex: '-1' }, T.restorePhrase), h('p', {}, T.restorePhraseText), field(T.phraseInput, text), err,
      button(T.continue, () => {
        const entropy = entropyFromPhrase(text.value)
        if (!entropy) { err.textContent = T.phraseInvalid; return }
        text.value = ''
        choosePassword(entropy, () => unlocked(entropy))
      }), button(T.back, start, 'secondary'))
  }

  // File route: the file is the backup, so opening it with its password is the test.
  const restoreWithFile = () => {
    const file = input('file', { accept: '.json,application/json' }), pw = input('password', { autocomplete: 'current-password' }), err = errorLine()
    show(h('h1', { tabindex: '-1' }, T.restoreFile), field(T.fileInput, file), field(T.password, pw), err,
      button(T.continue, async () => {
        let parsed: unknown
        try { parsed = JSON.parse(await readFile(file)) } catch { err.textContent = T.fileInvalid; return }
        if (!isSealed(parsed)) { err.textContent = T.fileInvalid; return }
        try { const entropy = await open(parsed, pw.value); await storeSealed(kv, parsed); unlocked(entropy) } catch (e) { fail(err, e) }
      }), button(T.back, start, 'secondary'))
  }

  const start = () => show(h('h1', { tabindex: '-1' }, T.welcome),
    button(T.create, createNew), button(T.restorePhrase, restoreWithPhrase, 'secondary'), button(T.restoreFile, restoreWithFile, 'secondary'))

  const locked = (sealed: SealedSecret) => {
    const pw = input('password', { autocomplete: 'current-password' }), err = errorLine()
    const go = async () => { try { unlocked(await open(sealed, pw.value)) } catch { err.textContent = T.wrongPassword } }
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') void go() })
    show(h('h1', { tabindex: '-1' }, T.unlockTitle), pending ? h('p', { class: 'warning' }, T.pendingRequest) : null, h('p', {}, `${T.fingerprint}: ${sealed.fingerprint}`), field(T.password, pw), err, button(T.unlock, go))
  }

  // ---------------------------------------------------------------- unlocked
  const unlocked = async (entropy: Uint8Array) => {
    const registry = await encryptedRegistry(kv, entropy)
    let signer = new Gen2Signer(seedOf(entropy), registry, { maxFeeRateSatPerVb: await loadFeeCap(kv) })
    const fp = fingerprintOf(entropy)

    const confirm = (r: Gen2Review & { payee?: { role: Gen2Role; address: string } }, note?: string): Promise<boolean> => new Promise((resolve) => {
      const ok = button(T.sign, () => resolve(true))
      armAfterDelay(ok)
      show(h('h1', { tabindex: '-1' }, T.confirmTitle), h('p', {}, T.confirmText),
        h('dl', {},
          h('dt', {}, T.escrow), h('dd', {}, r.escrowId),
          h('dt', {}, T.role), h('dd', {}, ROLE[r.role]),
          h('dt', {}, T.wayOut), h('dd', {}, PATH[r.path]),
          ...(r.payee ? [h('dt', {}, T.paysTo), h('dd', {}, `${ROLE[r.payee.role]}: ${T.payeeChecked}`)] : []),
          h('dt', {}, T.network), h('dd', {}, r.network),
          h('dt', {}, T.input), h('dd', {}, btc(r.inputSats)),
          ...r.outputs.flatMap((o) => [h('dt', {}, T.toAddress), h('dd', { class: 'long' }, o.address), h('dt', {}, T.amount), h('dd', {}, btc(o.valueSats))]),
          h('dt', {}, T.fee), h('dd', {}, `${btc(r.feeSats)}; ${T.feeCap}: ${r.maxFeeRateSatPerVb}`)),
        note ? h('p', { class: 'note' }, note) : null, ok, button(T.cancel, () => resolve(false), 'secondary'), h('p', { class: 'note' }, T.cancelText))
    })

    const signFlow = async (d: Gen2Decision, err: HTMLElement) => {
      let review: Gen2Review
      try { review = await signer.review(d) } catch (e) { fail(err, e); return }
      if (!(await confirm(review))) { home(); return }
      // Past the confirmation the earlier screen is gone: a refusal gets a screen of its own.
      try {
        const psbt = await signer.sign(d)
        const name = `${d.escrowId}-${review.role.toLowerCase()}.psbt`
        download(name, psbt)
        show(h('h1', { tabindex: '-1' }, T.signed), button(T.downloadPsbt, () => download(name, psbt)), button(T.back, home, 'secondary'))
      } catch (e) {
        const line = errorLine()
        fail(line, e)
        show(h('h1', { tabindex: '-1' }, T.notSigned), line, button(T.back, home, 'secondary'))
      }
    }

    const join = () => {
      const id = input(), role = h('select', {}, ...ROLES.map((r) => h('option', { value: r }, ROLE[r]))) as HTMLSelectElement
      const err = errorLine(), xpubOut = area(3); xpubOut.readOnly = true
      const policy = area(6)
      const step2 = h('div', { hidden: '' }, h('p', {}, T.xpubText), xpubOut, field(T.policyInput, policy), button(T.checkPolicy, async () => {
        let p: unknown
        try { p = JSON.parse(policy.value) } catch { err.textContent = T.policyBad; return }
        const pol = p as { template?: unknown; keys?: unknown }
        if (typeof pol?.template !== 'string' || !Array.isArray(pol.keys)) { err.textContent = T.policyBad; return }
        const ok = button(T.register, async () => {
          try { await signer.register(id.value, NETWORK, role.value as Gen2Role, { template: pol.template as string, keys: (pol.keys as unknown[]).map(String) }); home() } catch (e) { fail(err2, e) }
        })
        const err2 = errorLine()
        armAfterDelay(ok)
        // Checked here before the confirmation; register() checks again before storing.
        const policyValue = { template: pol.template as string, keys: (pol.keys as unknown[]).map(String) }
        const check = verifyGen2Policy(policyValue, NETWORK, { role: role.value as Gen2Role, xpub: xpubOut.value })
        if (!check.ok) { err.textContent = refusal(check.reason); return }
        show(h('h1', { tabindex: '-1' }, T.registerTitle), h('p', {}, T.registerText),
          h('dl', {}, h('dt', {}, T.escrowId), h('dd', {}, id.value), h('dt', {}, T.role), h('dd', {}, ROLE[role.value as Gen2Role]),
            h('dt', {}, T.network), h('dd', {}, NETWORK), h('dt', {}, T.address), h('dd', { class: 'long' }, gen2EscrowFromPolicy(policyValue, NETWORK).address)),
          err2, ok, button(T.cancel, home, 'secondary'))
      }))
      show(h('h1', { tabindex: '-1' }, T.joinTitle), field(T.escrowId, id), field(T.yourRole, role), err,
        button(T.showXpub, async () => {
          err.textContent = ''
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(id.value)) { err.textContent = T.escrowIdBad; return }
          try { xpubOut.value = await signer.accountXpub(id.value, NETWORK, role.value as Gen2Role); id.readOnly = true; role.disabled = true; step2.hidden = false } catch (e) { fail(err, e) }
        }), step2, button(T.back, home, 'secondary'))
    }

    const recordDeposit = (escrowId: string) => {
      const hex = area(5), err = errorLine()
      show(h('h1', { tabindex: '-1' }, T.depositTitle), h('p', {}, T.depositText), field(T.depositInput, hex), err,
        button(T.recordAndDownload, async () => {
          try {
            const { recoveryFile } = await signer.recordDeposit(escrowId, hex.value)
            download(`${escrowId}-recovery.json`, recoveryFile, 'application/json')
            await registry.markSaved(escrowId, nowText())
            home()
          } catch (e) { fail(err, e) }
        }), button(T.back, home, 'secondary'))
    }

    const redownloadRecovery = async (escrowId: string) => {
      const r = await registry.get(escrowId)
      if (!r?.funded) return
      const funded = { txid: r.funded.txid, vout: r.funded.vout, amountSats: BigInt(r.funded.amountSats) }
      const text = 'policyVersion' in r.policy ? gen2RecoveryFileV3(r.policy, r.network, r.role, funded, escrowId) : gen2RecoveryFile(r.policy, r.network, r.role, funded, escrowId)
      download(`${escrowId}-recovery.json`, text, 'application/json')
      await registry.markSaved(escrowId, nowText())
      home()
    }

    const restoreEscrow = () => {
      const file = input('file', { accept: '.json,application/json' }), hex = area(5), err = errorLine()
      show(h('h1', { tabindex: '-1' }, T.recoveryTitle), h('p', {}, T.recoveryText), field(T.recoveryInput, file), field(T.depositInput, hex), err,
        button(T.continue, async () => {
          try {
            const r = await signer.restore(await readFile(file), hex.value, NETWORK)
            await registry.markSaved(r.escrowId, nowText(), true) // the person already holds this file
            home()
          } catch (e) { fail(err, e) }
        }), button(T.back, home, 'secondary'))
    }

    const newExit = async (escrowId: string) => {
      const r = (await registry.get(escrowId))!
      const way = h('select', {}, ...PATHS_OF[r.role].map((p) => h('option', { value: p }, PATH[p]))) as HTMLSelectElement
      const outs = area(4), err = errorLine()
      show(h('h1', { tabindex: '-1' }, T.exitTitle), h('p', {}, `${T.escrowId}: ${escrowId}`), field(T.wayOut, way), field(T.outputsInput, outs), err,
        button(T.review, () => {
          const lines = outs.value.split('\n').map((l) => l.trim()).filter(Boolean)
          const outputs = lines.map((l) => l.split(/\s+/)).map(([address, value]) => ({ address: address ?? '', value: value ?? '' }))
          if (!outputs.length || outputs.some((o) => !o.address || !/^\d+$/.test(o.value))) { err.textContent = T.outputsBad; return }
          if (!r.funded) { err.textContent = T.noDeposit; return }
          void signFlow({
            escrowId, path: way.value as Gen2SpendPath, funded: { txid: r.funded.txid, vout: r.funded.vout, amountSats: BigInt(r.funded.amountSats) },
            outputs: outputs.map((o) => ({ address: o.address, valueSats: BigInt(o.value) })),
          }, err)
        }), button(T.back, home, 'secondary'))
    }

    // A signing request from the Market: the same review and confirmation; opening it never signs (the person confirms).
    // A proof request: what is proved, no funds; the same confirmation, cancellation and return as a release.
    const proofFlow = async (req: ProofRequest, err: HTMLElement) => {
      const registration = req?.payloadVersion === 2
      let shown: Awaited<ReturnType<Gen2Signer['reviewProof']>>
      try {
        shown = registration ? { ...(await signer.reviewKeyRegistration(req as unknown as KeyRegistrationRequest)), operation: 'KEY_POSSESSION' } : await signer.reviewProof(req)
      } catch (e) { fail(err, e); return }
      const back = allowedReturn(req.returnTo) !== null
      const confirmed = await new Promise<boolean>((resolve) => {
        const ok = button(T.sign, () => resolve(true))
        armAfterDelay(ok)
        show(h('h1', { tabindex: '-1' }, T.proofTitle), h('p', {}, T.noFunds),
          h('dl', {},
            h('dt', {}, T.escrow), h('dd', {}, shown.escrowId),
            h('dt', {}, T.role), h('dd', {}, ROLE[shown.role]),
            h('dt', {}, T.network), h('dd', {}, shown.network),
            ...(shown.operation === 'PAYOUT_DESTINATION'
              ? [h('dt', {}, T.proofDestination), h('dd', { class: 'long' }, String(shown.address)), h('dt', {}, T.forDeposit), h('dd', { class: 'long' }, `${shown.funded!.txid}:${shown.funded!.vout}`)]
              : [h('dt', {}, T.proofPossession), h('dd', {}, T.proofPossessionText)])),
          back ? h('p', { class: 'note' }, T.returnNote) : null, ok, button(T.cancel, () => resolve(false), 'secondary'), h('p', { class: 'note' }, T.cancelText))
      })
      if (!confirmed) {
        let gone = false
        try { gone = back && returnToMarket(req.returnTo, cancelEscrowSigningRequest(req)) } catch { /* fall through */ }
        if (!gone) home()
        return
      }
      try {
        const answer = registration ? await signer.signKeyRegistration(req as unknown as KeyRegistrationRequest) : await signer.signProof(req)
        if (returnToMarket(req.returnTo, answer)) return
        const res = JSON.stringify(answer)
        const name = `${shown.escrowId}-${shown.role.toLowerCase()}-prova.json`
        download(name, res, 'application/json')
        show(h('h1', { tabindex: '-1' }, T.signedRequest), button(T.downloadResponse, () => download(name, res, 'application/json')), button(T.back, home, 'secondary'))
      } catch (e) {
        const line = errorLine()
        fail(line, e)
        show(h('h1', { tabindex: '-1' }, T.notSigned), line, button(T.back, home, 'secondary'))
      }
    }

    // A setup request: checked here first (own keys, the policy, the deposit's exact output), then one confirmation.
    const setupFlow = async (req: EscrowSigningRequest, err: HTMLElement) => {
      let title: string, text: string, rows: Child[]
      try {
        if (req.operation === 'KEY_POSSESSION') {
          await signer.reviewKeyRound(req as EscrowSigningRequest<Gen2KeyRoundPayloadV3>)
          title = T.keyRoundTitle; text = T.keyRoundText; rows = []
        } else if (req.operation === 'POLICY_CONFIRMATION') {
          const s = await signer.reviewPolicyConfirmation(req as EscrowSigningRequest<Gen2PolicyConfirmationPayloadV1>)
          title = T.policyTitle; text = T.policyText
          rows = [h('dt', {}, T.address), h('dd', { class: 'long' }, s.address), h('dt', {}, T.checksum), h('dd', {}, s.checksum)]
        } else {
          const s = await signer.reviewDepositRecord(req as EscrowSigningRequest<Gen2DepositRecordPayloadV1>)
          title = T.depositTitle; text = T.depositRecordText
          rows = [h('dt', {}, T.address), h('dd', { class: 'long' }, s.address), h('dt', {}, T.deposit), h('dd', {}, btc(s.funded.amountSats)), h('dt', {}, T.forDeposit), h('dd', { class: 'long' }, `${s.funded.txid}:${s.funded.vout}`)]
        }
      } catch (e) { fail(err, e); return }
      const role = (req.payload as { role: Gen2Role }).role
      const back = allowedReturn(req.returnTo) !== null
      const confirmed = await new Promise<boolean>((resolve) => {
        const ok = button(T.confirm, () => resolve(true))
        armAfterDelay(ok)
        show(h('h1', { tabindex: '-1' }, title), h('p', {}, text),
          h('dl', {}, h('dt', {}, T.escrow), h('dd', {}, req.escrowId), h('dt', {}, T.role), h('dd', {}, ROLE[role]), h('dt', {}, T.network), h('dd', {}, NETWORK), ...rows),
          back ? h('p', { class: 'note' }, T.returnNote) : null, ok, button(T.cancel, () => resolve(false), 'secondary'), h('p', { class: 'note' }, T.cancelText))
      })
      if (!confirmed) {
        let gone = false
        try { gone = back && returnToMarket(req.returnTo, cancelEscrowSigningRequest(req)) } catch { /* fall through */ }
        if (!gone) home()
        return
      }
      try {
        let answer: EscrowSigningResponse
        if (req.operation === 'KEY_POSSESSION') answer = await signer.signKeyRound(req as EscrowSigningRequest<Gen2KeyRoundPayloadV3>)
        else if (req.operation === 'POLICY_CONFIRMATION') answer = await signer.signPolicyConfirmation(req as EscrowSigningRequest<Gen2PolicyConfirmationPayloadV1>)
        else {
          const { response, recoveryFile } = await signer.signDepositRecord(req as EscrowSigningRequest<Gen2DepositRecordPayloadV1>)
          download(`${req.escrowId}-recovery.json`, recoveryFile, 'application/json')
          await registry.markSaved(req.escrowId, nowText())
          answer = response
        }
        const res = JSON.stringify(answer)
        const name = `${req.escrowId}-${role.toLowerCase()}-resposta.json`
        // The recovery file is saved before leaving: the return waits for the person's click.
        if (req.operation !== 'DEPOSIT_RECORD' && returnToMarket(req.returnTo, answer)) return
        if (req.operation === 'DEPOSIT_RECORD' && back) {
          show(h('h1', { tabindex: '-1' }, T.recoverySaved), button(T.returnToTrade, () => { if (!returnToMarket(req.returnTo, answer)) home() }))
          return
        }
        download(name, res, 'application/json')
        show(h('h1', { tabindex: '-1' }, T.signedRequest), button(T.downloadResponse, () => download(name, res, 'application/json')), button(T.back, home, 'secondary'))
      } catch (e) {
        const line = errorLine()
        fail(line, e)
        show(h('h1', { tabindex: '-1' }, T.notSigned), line, button(T.back, home, 'secondary'))
      }
    }

    const requestFlow = async (req: SpendRequest, err: HTMLElement) => {
      // Only requests for the network this build fixed; the request's own claim never changes it.
      if (!requestMatchesBuild(req, NETWORK)) { fail(err, new Error('unknown network for this chain')); return }
      if (isSetup(req)) { await setupFlow(req as unknown as EscrowSigningRequest, err); return }
      if (PROOFS.includes(String(req?.operation))) { await proofFlow(req as unknown as ProofRequest, err); return }
      let review: Gen2Review
      try { review = await signer.reviewRequest(req) } catch (e) { fail(err, e); return }
      const back = allowedReturn(req.returnTo) !== null
      if (!(await confirm(review, back ? T.returnNote : undefined))) {
        // A cancellation goes back too; it carries no signature and the Market never treats it as one.
        let gone = false
        try { gone = back && returnToMarket(req.returnTo, cancelEscrowSigningRequest(req)) } catch { /* fall through */ }
        if (!gone) home()
        return
      }
      try {
        const answer = await signer.signRequest(req)
        if (returnToMarket(req.returnTo, answer)) return
        const res = JSON.stringify(answer)
        const name = `${review.escrowId}-${review.role.toLowerCase()}-resposta.json`
        download(name, res, 'application/json')
        show(h('h1', { tabindex: '-1' }, T.signedRequest), button(T.downloadResponse, () => download(name, res, 'application/json')), button(T.back, home, 'secondary'))
      } catch (e) {
        const line = errorLine()
        fail(line, e)
        show(h('h1', { tabindex: '-1' }, T.notSigned), line, button(T.back, home, 'secondary'))
      }
    }

    const signReceived = () => {
      const file = input('file', { accept: '.json,.psbt' }), text = area(4), err = errorLine()
      show(h('h1', { tabindex: '-1' }, T.receivedTitle), field(T.psbtInput, file), text, err,
        button(T.review, async () => {
          const psbt = ((await readFile(file)) || text.value).trim()
          if (psbt.startsWith('{')) {
            let req: SpendRequest
            try { req = JSON.parse(psbt) } catch { err.textContent = T.requestNotJson; return }
            await requestFlow(req, err)
            return
          }
          for (const r of await registry.list()) {
            const d = await signer.decisionFromPsbt(psbt, r.escrowId).catch(() => null)
            if (d) { await signFlow(d, err); return }
          }
          // Say why for the escrow whose deposit it spends, if any.
          err.textContent = T.noEscrowForPsbt
        }), button(T.back, home, 'secondary'))
    }

    const combine = () => {
      // Files chosen at different times add up: people pick one file, then the other.
      const files = input('file', { accept: '.psbt', multiple: '' }), err = errorLine(), out = h('div', {}), chosen = h('p', { class: 'note' })
      const picked = new Map<string, string>() // file content → name
      const showPicked = () => { chosen.textContent = picked.size ? T.psbtChosen([...picked.values()]) : '' }
      files.addEventListener('change', async () => {
        const names = Array.from(files.files ?? [], (f) => f.name)
        ;(await readFiles(files)).forEach((text, i) => { if (!picked.has(text.trim())) picked.set(text.trim(), names[i]!) })
        files.value = ''
        showPicked()
      })
      show(h('h1', { tabindex: '-1' }, T.combineTitle), h('p', {}, T.combineText), field(T.psbtFiles, files), chosen,
        button(T.clearPsbts, () => { picked.clear(); showPicked(); out.replaceChildren() }, 'secondary'), err, out,
        button(T.continue, async () => {
          err.textContent = ''; out.replaceChildren()
          const psbts = [...picked.keys()]
          for (const r of await registry.list()) {
            if (!(await signer.decisionFromPsbt(psbts[0] ?? '', r.escrowId).catch(() => null))) continue
            try {
              const res = await signer.combine(psbts, r.escrowId)
              const who = res.signers.map((s) => ROLE[s]).join(', ')
              if (!res.complete) {
                out.replaceChildren(h('p', {}, T.incomplete(who)), h('p', {}, T.partialText), button(T.downloadCleanPsbt, () => download(`${r.escrowId}-partial.psbt`, res.psbt)))
              } else {
                const tx = area(6); tx.readOnly = true; tx.value = res.txHex
                out.replaceChildren(h('p', {}, T.complete(who)), field(T.txHex, tx), button(T.downloadTx, () => download(`${r.escrowId}-final.txt`, res.txHex, 'text/plain')))
              }
            } catch (e) { fail(err, e) }
            return
          }
          err.textContent = T.noEscrowForPsbt
        }), button(T.back, home, 'secondary'))
    }

    const home = async () => {
      const records = await registry.records()
      const uncovered = records.filter((x) => x.registration.funded && !x.recoverySavedAt).length // before the deposit there is nothing to recover
      const cap = input('number', { min: '1', step: '1', value: String(await loadFeeCap(kv)) }), capErr = errorLine()
      show(
        h('h1', { tabindex: '-1' }, T.escrows),
        h('p', { class: 'note' }, `${T.fingerprint}: ${fp}`),
        uncovered > 0 && h('p', { class: 'warning', role: 'alert' }, T.uncoveredBanner(uncovered)),
        records.length === 0 ? h('p', {}, T.none) : h('ul', { class: 'escrows' }, ...records.map(({ registration: r, recoverySavedAt, recoveryRestored }) => h('li', {},
          h('h2', {}, r.escrowId),
          h('dl', {}, h('dt', {}, T.role), h('dd', {}, ROLE[r.role]), h('dt', {}, T.address), h('dd', { class: 'long' }, r.address),
            r.funded && h('dt', {}, T.deposit), r.funded && h('dd', {}, btc(BigInt(r.funded.amountSats)))),
          !r.funded ? h('p', { class: 'note' }, T.noDeposit) : recoverySavedAt ? h('p', { class: 'note' }, (recoveryRestored ? T.restoredAt : T.savedAt)(recoverySavedAt)) : h('p', { class: 'warning' }, T.notCovered),
          !r.funded ? button(T.recordDeposit, () => recordDeposit(r.escrowId)) : button(T.newExit, () => void newExit(r.escrowId)),
          r.funded && button(T.downloadRecovery, () => void redownloadRecovery(r.escrowId), 'secondary'),
        ))),
        h('section', {}, button(T.join, join), button(T.restoreEscrow, restoreEscrow, 'secondary'), button(T.signReceived, signReceived, 'secondary'), button(T.combine, combine, 'secondary')),
        h('section', {}, field(T.feeCap, cap), h('p', { class: 'note' }, T.feeCapText), capErr, button(T.saveFeeCap, async () => {
          try { await storeFeeCap(kv, Number(cap.value)); signer = new Gen2Signer(seedOf(entropy), registry, { maxFeeRateSatPerVb: Number(cap.value) }); home() } catch (e) { fail(capErr, e) }
        }, 'secondary')),
        h('section', {}, button(T.downloadBackup, async () => { const s = await loadSealed(kv); if (s) download('sails-escrow-signer-backup.json', JSON.stringify(s, null, 2), 'application/json') }, 'secondary'),
          button(T.lock, () => location.reload(), 'secondary')),
      )
    }
    // A request that came in the URL only fills the review; signing still needs the person's confirmation.
    if (pending) {
      const req = pending as SpendRequest
      pending = null
      const err = errorLine()
      show(h('h1', { tabindex: '-1' }, T.receivedTitle), err, button(T.back, home, 'secondary'))
      void requestFlow(req, err)
    } else void home()
  }

  const sealed = await loadSealed(kv).catch(() => undefined)
  if (sealed) locked(sealed)
  else start()
}

