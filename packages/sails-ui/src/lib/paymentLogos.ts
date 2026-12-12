/**
 * Official logos, taken from each brand's own kit and shown only to say the method is accepted. If a brand ever asks
 * for one to be removed, delete its file and its line here: nothing else depends on it.
 * Official logos (PO authorised 2026-12-12 for all listed methods; files taken from each brand's own site or kit). Files live in
 * public/payment-logos (SVG, 3 to 14 KB each, served from the app itself: never load a logo from the brand's
 * site, that would tell a third party who is browsing). A method without a file keeps the neutral category icon.
 * Source and rule status of each file: EPM-registros/UI_moedas_e_meios_de_pagamento_levantamento_2026-12-11.md.
 * Adding a logo = drop a small SVG in that folder and one line here, after checking the brand's own rules.
 */
import type { PaymentMethod } from '../types'

const FILES: Partial<Record<PaymentMethod, string>> = {
  CASH_APP: 'cash-app.svg', // press kit cash.app/press/assets (symbol, 2025-06)
  WERO: 'wero.svg', // media kit wero-wallet.eu/brand-center (badge)
  MERCADO_PAGO: 'mercado-pago.svg', // mercadopago.cl/mp/logo-oficial, unedited (13 KB; dark blue, so shown on a light chip)
  PAYPAL: 'paypal.png', // official PayPal monogram (brand kit PNG), scaled to 64 px high, not redrawn
  VENMO: 'venmo.png', // official Venmo logo (brand kit PNG), scaled, not redrawn
  BLIK: 'blik.png', // official BLIK logo (brand kit PNG), scaled, not redrawn
  // From each brand's own website or kit (header logo, scaled or cleaned only, never redrawn).
  WISE: 'wise.svg', REVOLUT: 'revolut.svg', ZELLE: 'zelle.png', NEQUI: 'nequi.svg', SKRILL: 'skrill.svg',
  NETELLER: 'neteller.svg', INTERAC: 'interac.svg', PAYONEER: 'payoneer.png', PIX: 'pix.png', BIZUM: 'bizum.svg',
  YAPE: 'yape.png', BANCOLOMBIA: 'bancolombia.svg',
  ALIPAY: 'alipay.svg', WECHAT_PAY: 'wechat-pay.svg', ASTROPAY: 'astropay.svg', AIRTM: 'airtm.svg', PICPAY: 'picpay.png',
  PLIN: 'plin.png', STRIKE: 'strike.svg', SWISH: 'swish.svg', IDEAL: 'ideal.svg', GCASH: 'gcash.svg', DAVIPLATA: 'daviplata.svg',
}

/** Logos that vanish on one theme sit on a small chip: dark-ink logos on a light chip, white/light logos on a dark chip. */
const LIGHT_CHIP = new Set<PaymentMethod>(['MERCADO_PAGO', 'NEQUI', 'NETELLER', 'BIZUM', 'BANCOLOMBIA', 'PIX', 'WECHAT_PAY', 'ASTROPAY', 'AIRTM', 'STRIKE', 'SWISH'])
const DARK_CHIP = new Set<PaymentMethod>(['WISE', 'REVOLUT', 'ZELLE', 'SKRILL', 'ALIPAY', 'DAVIPLATA'])
export const paymentLogoChip = (m: PaymentMethod): 'light' | 'dark' | undefined => (LIGHT_CHIP.has(m) ? 'light' : DARK_CHIP.has(m) ? 'dark' : undefined)

/** URL of the method's logo, or undefined when it has none. */
export const paymentLogoUrl = (m: PaymentMethod): string | undefined => {
  const f = FILES[m]
  return f ? `${import.meta.env.BASE_URL}payment-logos/${f}` : undefined
}
