/**
 * Where the escrow signer opens. A build-time address always wins. Without one, the local default follows the host the
 * Market itself is opened on, but only localhost or 127.0.0.1 (two origins, so two separate vaults on one machine);
 * any other host gets the fixed default.
 */
const DEFAULT_SIGNER_HOST = 'localhost'
const LOCAL_HOSTS = ['localhost', '127.0.0.1']
export const signerUrlFor = (configured: string | undefined, hostname: string): string =>
  configured ?? `http://${LOCAL_HOSTS.includes(hostname) ? hostname : DEFAULT_SIGNER_HOST}:5241/escrow-signer.html`
