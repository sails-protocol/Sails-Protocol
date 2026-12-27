#!/usr/bin/env node
/**
 * Sails UI layout audit (plan item 4.4, issue #746). Opens the running dev server in demo mode and checks every
 * main screen at every width, in both themes and both menu positions (optionally in every language):
 *   - no horizontal page scroll;
 *   - no text cut by an ellipsis (except monospace identifiers, which truncate on purpose);
 *   - no text pushed off screen outside a scroll container;
 *   - no text squeezed to a sliver (a flex column under 4px wide that still holds text);
 *   - up to 1366px (phones and tablets), interactive controls at least 44px tall when the pointer is coarse
 *     (touch); an invisible ::after hit area (`hit-area` utility) counts; subpixel layout (43.99) counts as 44.
 * Every screen runs signed in and signed out, at 100% text and, at 375/414/600/768/1024, at 200% text (WCAG 1.4.4).
 * 200% is the browser's own font-size setting (Chromium `Page.setFontSizes`, default 32 px): tokens and rem breakpoints
 * follow it, as they do for a person who raised the text size (a 768 px tablet then gets the phone layout). Setting the
 * root font size in CSS instead would grow the text but not the breakpoints, a layout no browser produces.
 * Widths are measured on the document's clientWidth: a mobile browser (`isMobile`) widens innerWidth to fit
 * overflowing content, which would hide the overflow.
 *
 * Usage (from the repository root, with the Sails UI dev server running):
 *   node packages/sails-ui/scripts/layout-audit.mjs [--base http://localhost:5173] [--quick] [--locales]
 *     --quick    1440, 834, 375 and 320 only
 *     --locales  also run pt-BR, en, es, fr and de (default: pt-BR only)
 *     --widths   comma list of widths (e.g. 768,375), overrides --quick
 *     --only     comma list of route prefixes (e.g. /markets)
 *     --text     100, 200 or both (default both)
 *     --auth     in, out or both (default both)
 * Exits with code 1 when any check fails and prints the failing screen/width/theme/menu/locale.
 * Uses its own browser; it never touches an existing browser tab.
 */
import { chromium } from '@playwright/test'

const args = process.argv.slice(2)
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback }
const BASE = arg('--base', 'http://localhost:5173')
const WIDTHS = arg('--widths', '') ? arg('--widths', '').split(',').map(Number) : args.includes('--quick') ? [1440, 834, 375, 320] : [1440, 1366, 1280, 1152, 1024, 900, 768, 744, 640, 600, 414, 375, 320]
const LOCALES = args.includes('--locales') ? ['pt-BR', 'en', 'es', 'fr', 'de'] : ['pt-BR']
const THEMES = ['dark', 'light']
const MENUS = ['side', 'top']
const TEXT_200_WIDTHS = [375, 414, 600, 768, 1024]
const TEXTS = { 100: [100], 200: [200] }[arg('--text', '')] ?? [100, 200]
const AUTHS = { in: [true], out: [false] }[arg('--auth', '')] ?? [true, false]

// Main screens reachable by URL. Flows with steps (wizards, dialogs) are covered by each lot's own audit.
const ROUTES = [
  '/', '/trades', '/trades/history', '/trades/offers', '/trades/disputes', '/profile',
  '/markets', '/markets/mine', '/markets/new', '/markets/join', '/markets/demo-market-boreal', '/markets/demo-market-meu', '/markets/demo-market-meu?tab=dashboard', '/markets/new?space=private',
  // A demo trade in FUNDS_LOCKED where the demo user is the buyer ("Marcar pagamento como enviado").
  '/trade/7e2c5b18-demo-a1',
  '/settings?section=wallet', '/settings?section=aparencia', '/settings?section=idioma',
  '/settings?section=notificacoes', '/settings?section=seguranca', '/settings?section=identidade', '/settings?section=no-sails',
  '/settings?section=comunidades', '/settings?section=ajuda', '/settings/help/faq',
].filter((r) => !arg('--only', '') || arg('--only', '').split(',').some((o) => r.startsWith(o)))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Client-side navigation keeps the in-memory demo session (a full reload would drop it).
const go = async (page, url) => { await page.evaluate((u) => { history.pushState(null, '', u); dispatchEvent(new PopStateEvent('popstate')) }, url); await sleep(400) }

async function signInDemo(page) {
  await page.goto(`${BASE}/?demo=1`)
  await page.waitForLoadState('networkidle').catch(() => {})
  await go(page, '/login')
  const pw = page.locator('input[type=password]')
  await pw.first().waitFor()
  // Fixed demo passphrase: demo mode runs only in development and sends nothing to a Sails node.
  for (let i = 0; i < await pw.count(); i++) await pw.nth(i).fill('demo-audit-pass')
  // Enter submits the form in every language, whatever the button copy says.
  await pw.last().press('Enter')
  // Without a session the "signed in" run would measure the visitor's screens: stop instead.
  await pw.first().waitFor({ state: 'detached', timeout: 15000 })
    .catch(() => { throw new Error('Layout audit: the demo sign-in did not complete, so no signed-in screen was measured') })
  await sleep(1500)
  for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); await sleep(120) }
}

async function check(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth
    const coarse = matchMedia('(pointer: coarse)').matches
    const out = { scroll: document.documentElement.scrollWidth > vw + 1, truncated: [], offscreen: [], squeezed: [], small: [] }
    const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && !el.closest('.sr-only,[aria-hidden=true]') }
    for (const el of document.body.querySelectorAll('*')) {
      if (!visible(el)) continue
      const cs = getComputedStyle(el)
      const txt = (el.innerText || '').trim().slice(0, 40)
      if (!txt) continue
      if (cs.textOverflow === 'ellipsis' && !el.closest('.font-mono,.mono-id') && el.scrollWidth > el.clientWidth + 1) out.truncated.push(txt)
      // A flex column squeezed to (almost) nothing still has text but no room to show it.
      if (el.clientWidth < 4 && el.scrollWidth > 20) out.squeezed.push(txt)
      const r = el.getBoundingClientRect()
      if ((r.right > vw + 1 || r.left < -1) && el.children.length === 0) {
        let p = el.parentElement, inScroller = false
        while (p && p !== document.body) { const ox = getComputedStyle(p).overflowX; if (ox === 'auto' || ox === 'scroll') { inScroller = true; break } p = p.parentElement }
        if (!inScroller) out.offscreen.push(txt)
      }
    }
    if (vw <= 1366 && coarse) for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), textarea, [role=tab]')) {
      if (!visible(el)) continue
      if (el.matches('input[type=radio], input[type=checkbox]') && el.closest('label')) continue // the label is the target
      const after = getComputedStyle(el, '::after')
      const h = Math.max(el.getBoundingClientRect().height, after.position === 'absolute' ? parseFloat(after.height) || 0 : 0)
      if (h < 43.5) out.small.push(`${(el.getAttribute('aria-label') || el.innerText || el.tagName).trim().slice(0, 24)}:${Math.round(h)}`)
    }
    for (const k of ['truncated', 'offscreen', 'squeezed', 'small']) out[k] = [...new Set(out[k])].slice(0, 6)
    return out
  })
}

const failures = []
let total = 0
const browser = await chromium.launch()
try {
  for (const locale of LOCALES) for (const theme of THEMES) for (const menu of MENUS) for (const signedIn of AUTHS) {
    for (const touch of [false, true]) {
      const widths = touch ? WIDTHS.filter((w) => w <= 1366) : WIDTHS
      if (!widths.length) continue
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme, hasTouch: touch, isMobile: touch })
      await ctx.addInitScript(([m, t, l]) => {
        try {
          for (const [st, pre] of [[localStorage, ''], [sessionStorage, 'sails_demo_shadow:']]) {
            st.setItem(pre + 'sails_ui_nav_position', m); st.setItem(pre + 'sails_ui_theme', t)
            st.setItem(pre + 'sails_ui_locale', l)
          }
        } catch { /* storage blocked: defaults apply */ }
      }, [menu, theme, locale])
      const page = await ctx.newPage()
      const cdp = await ctx.newCDPSession(page)
      if (signedIn) await signInDemo(page)
      else {
        await page.goto(`${BASE}/?demo=1`)
        await page.waitForLoadState('networkidle').catch(() => {})
      }
      for (const text of TEXTS) for (const width of widths) {
        if (text === 200 && !TEXT_200_WIDTHS.includes(width)) continue
        await page.setViewportSize({ width, height: 900 })
        // Applies live, so the in-memory demo session survives (a reload would sign out).
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: text === 200 ? 32 : 16 } })
        for (const route of ROUTES) {
          await go(page, route)
          const r = await check(page)
          total++
          if (r.scroll || r.truncated.length || r.offscreen.length || r.squeezed.length || r.small.length) failures.push({ route, width, theme, menu, locale, touch, text, signedIn, ...r })
        }
      }
      await ctx.close()
    }
  }
} finally {
  await browser.close()
}

console.log(`Layout audit: ${total - failures.length}/${total} ok`)
for (const f of failures) console.log(`FAIL ${f.route} ${f.width}px ${f.text}% ${f.signedIn ? 'in' : 'out'} ${f.theme} ${f.menu} ${f.locale}${f.touch ? ' touch' : ''}`,JSON.stringify({ scroll: f.scroll, truncated: f.truncated, offscreen: f.offscreen, squeezed: f.squeezed, small: f.small }))
process.exit(failures.length ? 1 : 0)
