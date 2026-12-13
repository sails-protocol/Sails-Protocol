/**
 * The automatic return to the Market (E5): only to a destination on the fixed list built into this package, compared
 * by exact origin and path, https only (http://localhost only in the local build). Anything else: no return, the
 * answer becomes a file. The only place that navigates.
 */
import type { EscrowSigningResponse } from '../../../sails-sdk/src/modules/escrow-signing'
import { escrowSigningFragment } from '../../../sails-sdk/src/modules/escrow-signing-transport'

declare const __ESCROW_SIGNER_RETURN_TO__: string[] | undefined
declare const __ESCROW_SIGNER_LOCALHOST__: boolean | undefined
const LIST: readonly string[] = typeof __ESCROW_SIGNER_RETURN_TO__ !== 'undefined' ? __ESCROW_SIGNER_RETURN_TO__ : []
const LOCALHOST = typeof __ESCROW_SIGNER_LOCALHOST__ !== 'undefined' && __ESCROW_SIGNER_LOCALHOST__ === true

export function allowedReturn(url: unknown, list: readonly string[] = LIST, localhost = LOCALHOST): string | null {
  if (typeof url !== 'string' || url.length > 2048) return null
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (u.username || u.password || u.hash) return null
  const localHttp = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
  if (u.protocol !== 'https:' && !(localHttp && localhost)) return null
  // Only the listed origin and path: a query or anything else the request carried is dropped.
  const to = u.origin + u.pathname
  return list.includes(to) ? to : null
}

/** Returns to the Market with the answer, replacing this page in the history. False when there is no allowed return. */
export function returnToMarket(url: unknown, response: EscrowSigningResponse): boolean {
  const to = allowedReturn(url)
  if (!to) return false
  location.replace(to + escrowSigningFragment('res', response))
  return true
}
