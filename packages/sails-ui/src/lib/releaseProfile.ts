/**
 * What differs between the two builds of one commit. This file is the release: MULTISIG signing on HOLD.
 * The only other profile lives outside src/ and is selected by its own Vite config (rehearsal/), never at run time.
 */
export interface ReleaseProfile {
  releaseId: string
  /** CTO 28 Despacho 033: flip only with the GK VERIFY and CTO GO on record. */
  signingHold: boolean
  /** The one Bitcoin network this build may ever sign on. */
  network: 'mainnet' | 'regtest'
}

export const releaseProfile: ReleaseProfile = {
  releaseId: 'release',
  signingHold: true,
  network: 'mainnet',
}
