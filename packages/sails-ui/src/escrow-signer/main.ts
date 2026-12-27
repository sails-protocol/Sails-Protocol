/** Entry of the escrow signer bundle (vite.escrow-signer.config.ts). The fragment module runs first and clears the URL. */
import { initialHash } from './fragment'
import { readEscrowSigningFragment } from '../../../sails-sdk/src/modules/escrow-signing-transport'
import { boot } from './app'

// A malformed fragment opens the usual first screen, without an error (it only ever fills the review, never signs).
void boot(document.getElementById('escrow-signer')!, undefined, readEscrowSigningFragment(initialHash, 'req'))
