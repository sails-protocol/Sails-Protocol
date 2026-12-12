// A-8 (CTO, 2026-12-05): the asset -> escrow-type map lives in three places that can drift apart: the server
// (escrow-providers.ts RECOMMENDED_ESCROW_TYPE + PRODUCTION_INELIGIBLE_TYPES), the SDK (settlement.ts
// RECOMMENDED_ESCROW_TYPE) and the UI (assetCatalog.ts PRODUCTION_ELIGIBLE, which marks a pair "available").
// This test reads all three as they are and fails on any divergence; it adds no fourth copy.
jest.mock('../src/config', () => ({ config: { isProduction: true } }))
jest.mock('../src/modules/open-settlement/wdk-settlement.provider', () => ({ wdkSettlementProvider: {} }))
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({ multisigProvider: {} }))
jest.mock('../src/modules/open-settlement/lightning-hodl.provider', () => ({ lightningHodlProvider: {} }))
jest.mock('../src/modules/open-settlement/safe-guard-evm.provider', () => ({ safeGuardEvmProvider: {} }))

import { ASSET_TYPE_VALUES } from '@satsails/p2p-schemas'
import { recommendedEscrowType as serverRecommended, assertDeploymentEligible } from '../src/modules/open-settlement/escrow-providers'
import { recommendedEscrowType as sdkRecommended } from '../packages/sails-sdk/src/modules/settlement'
import { ASSET_CATALOG } from '../packages/sails-ui/src/lib/assetCatalog'
import { DAY0_CLOSED_ASSETS, DAY0_CLOSED_ESCROW_TYPES } from '../src/common/day0-closed-rails'

const serverTypeOf = (asset: string): string | undefined => {
  try { return serverRecommended(asset as never) } catch (e) { if ((e as { reason?: string }).reason === 'UNAVAILABLE') return undefined; throw e }
}
const eligibleInProduction = (type: string): boolean => {
  try { assertDeploymentEligible(type); return true } catch (e) { if ((e as { reason?: string }).reason === 'DISABLED') return false; throw e }
}

describe("escrow-type map parity: server, SDK and UI agree (A-8)", () => {
  it.each([...ASSET_TYPE_VALUES])("asset %s: the SDK recommends the same escrow type as the server, or none for both", (asset) => {
    expect(sdkRecommended(asset as never)).toBe(serverTypeOf(asset))
  })

  it.each(ASSET_CATALOG.filter((p) => p.assetType !== null).map((p) => [p.id, p.assetType as string] as const))(
    "UI pair %s (%s) is available exactly when the server has a production-eligible, open rail for it",
    (_id, asset) => {
      const type = serverTypeOf(asset)
      const serverAllows = type !== undefined && eligibleInProduction(type) && !DAY0_CLOSED_ASSETS.has(asset) && !DAY0_CLOSED_ESCROW_TYPES.has(type)
      expect(ASSET_CATALOG.find((p) => p.assetType === asset)!.availability).toBe(serverAllows ? 'available' : 'soon')
    },
  )

  it("every UI pair without an AssetType stays unavailable", () => {
    for (const p of ASSET_CATALOG) if (p.assetType === null) expect(p.availability).toBe('soon')
  })
})
