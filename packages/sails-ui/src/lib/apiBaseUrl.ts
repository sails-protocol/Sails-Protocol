/** The node's address from the build setting. Set but empty = the page's own origin (web image behind one domain). */
export const apiBaseUrl = (configured: string | undefined, pageOrigin: string): string =>
  configured === '' ? pageOrigin : configured ?? 'http://localhost:3000'
