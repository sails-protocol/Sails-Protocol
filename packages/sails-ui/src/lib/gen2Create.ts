/**
 * Choosing the Gen-2 rail for a new negotiation, behind a flag (default off). Pure: the screen reads the flag and the choice,
 * the node decides whether the rail is open. Only the rails the Market may offer here are listed.
 */
export type CreationRail = 'MULTISIG' | 'MULTISIG_TAPROOT'

/** Rails the person may pick: the Gen-2 one only appears when the flag is on. */
export const railChoices = (gen2Enabled: boolean): CreationRail[] => (gen2Enabled ? ['MULTISIG', 'MULTISIG_TAPROOT'] : ['MULTISIG'])

/** The rail to ask the node for: nothing for the current default, so existing calls stay exactly as they are. */
export const requestedRail = (gen2Enabled: boolean, choice: CreationRail | undefined): CreationRail | undefined =>
  gen2Enabled && choice === 'MULTISIG_TAPROOT' ? 'MULTISIG_TAPROOT' : undefined

/** The escrow type to create: only Gen-2 names a type; everything else keeps the call it has today. */
export const escrowTypeToCreate = (rail: CreationRail | undefined): 'MULTISIG_TAPROOT' | undefined => (rail === 'MULTISIG_TAPROOT' ? rail : undefined)
