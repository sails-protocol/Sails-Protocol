/**
 * The sign-in dialog is one screen (PO, 2026-12-26). Source checks, like the other screen tests here: the Jest setup of
 * the repository does not compile .tsx. The behavior itself was checked in a browser.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'

const path = (p: string) => join(__dirname, '../src', p)
const read = (p: string) => readFileSync(path(p), 'utf8')
const login = read('pages/Login.tsx')
const entry = login.slice(login.indexOf('<LocalKeyStep'), login.indexOf("step === 'recover' ?"))
const field = login.slice(login.indexOf('function PassphraseInput'), login.indexOf('export function LocalKeyStep'))
const form = login.slice(login.indexOf('export function LocalKeyStep'))

describe('sign-in is one screen', () => {
  it('opens on the passphrase, with the other ways listed below it', () => {
    expect(login).toMatch(/useState<'entry' \| 'recover' \| 'activate'>\('entry'\)/)
    expect(entry).toContain("t('auth.login.otherTitle')")
    expect(entry.match(/<SettingsRow/g)).toHaveLength(3)
  })
  it('the ways that do not work yet say "Em breve" and have no action; only the demo opens the recovery flow', () => {
    expect(entry).toContain("{...(demo ? { onClick: () => setStep('recover') } : { plannedLabel: t('common.soon') })}")
    expect(entry).toMatch(/label="Satsails Wallet" plannedLabel=\{t\('common\.soon'\)\} \/>/)
    expect(entry).toMatch(/label="WalletConnect" plannedLabel=\{t\('common\.soon'\)\} \/>/)
    expect(entry.match(/onClick/g)).toHaveLength(1)
  })
  it('each passphrase field starts hidden, has its own named button, and both fields use it', () => {
    expect(field).toContain('useState(false)')
    expect(field).toContain("type={shown ? 'text' : 'password'}")
    expect(field).toContain("t(shown ? 'auth.local.hidePassphrase' : 'auth.local.showPassphrase')")
    expect(field).toContain('aria-label={label}')
    expect(form.match(/<PassphraseInput/g)).toHaveLength(2)
    expect(form).not.toMatch(/<Input\b/)
    for (const id of ['local-key-passphrase', 'local-key-confirm']) {
      expect(form).toContain(`htmlFor="${id}"`)
      expect(form).toContain(`id="${id}"`)
    }
  })
  it('a new key still needs the same passphrase twice', () => {
    expect(form).toContain('const canConnect = !!passphrase && !short && (isReturning || confirmation === passphrase)')
    expect(form).toContain('disabled={!canConnect}')
  })
  it('the main button wraps instead of pushing the dialog sideways at 200% text', () => {
    expect(form).toMatch(/<Button onClick=\{handleConnect\}[^>]*whitespace-normal/)
  })
})

describe('around the sign-in', () => {
  it('the unlock dialog keeps its own sentence: "Ela protege" needs the heading only the entry has', () => {
    expect(form).toContain("unlocking ? 'auth.unlock.description'")
    expect(t('auth.unlock.description')).not.toMatch(/^Ela /)
  })
  it('the tour opens only when the person asks for it', () => {
    expect(read('components/layout/Layout.tsx').match(/setTourOpen\(true\)/g)).toHaveLength(1)
    expect(existsSync(path('lib/onboarding.ts'))).toBe(false)
  })
})
