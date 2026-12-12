// Rehearsal build only: regtest, disposable keys, CI runner. Never a published image; refuses mainnet.
import type { ReleaseProfile } from '../src/lib/releaseProfile'

export const releaseProfile: ReleaseProfile = {
  releaseId: 'rehearsal-regtest',
  signingHold: false,
  network: 'regtest',
}
