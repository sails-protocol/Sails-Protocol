import { escrowTypeToCreate, railChoices, requestedRail } from '../src/lib/gen2Create'

describe("gen2 creation rail (behind a flag)", () => {
  it("offers Gen-2 only when the flag is on", () => {
    expect(railChoices(false)).toEqual(['MULTISIG'])
    expect(railChoices(true)).toEqual(['MULTISIG', 'MULTISIG_TAPROOT'])
  })
  it("asks the node for a rail only for an explicit Gen-2 choice, so today's calls do not change", () => {
    expect(requestedRail(false, 'MULTISIG_TAPROOT')).toBeUndefined()
    expect(requestedRail(true, 'MULTISIG')).toBeUndefined()
    expect(requestedRail(true, undefined)).toBeUndefined()
    expect(requestedRail(true, 'MULTISIG_TAPROOT')).toBe('MULTISIG_TAPROOT')
  })
  it("names the escrow type only for Gen-2", () => {
    expect(escrowTypeToCreate(undefined)).toBeUndefined()
    expect(escrowTypeToCreate('MULTISIG')).toBeUndefined()
    expect(escrowTypeToCreate('MULTISIG_TAPROOT')).toBe('MULTISIG_TAPROOT')
  })
})
