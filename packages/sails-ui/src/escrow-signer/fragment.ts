/**
 * First module the signer runs (imported first by main.ts): takes a `#req=` fragment and clears it from the address
 * bar before any other code runs, so it never stays in the URL or the history entry. The only module that reads the
 * fragment.
 */
export const initialHash: string = location.hash
if (initialHash) {
  try { history.replaceState(null, '', location.pathname) } catch { /* a local file may refuse; the value is already taken */ }
}
