/**
 * What the receiving-address card may say. "No address linked" is only true after a read that FINISHED and came back
 * empty: while the read is pending, or when it failed, the page says so instead (Codex review on #945).
 */
export type AddressRead = 'loading' | 'failed' | 'ready'
export type AddressView = 'loading' | 'failed' | 'active' | 'none'

export function addressView(read: AddressRead, hasActive: boolean): AddressView {
  if (read === 'loading') return 'loading'
  if (read === 'failed') return 'failed'
  return hasActive ? 'active' : 'none'
}
