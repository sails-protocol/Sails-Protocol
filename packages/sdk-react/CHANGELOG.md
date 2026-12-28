# Changelog

All notable changes to `@satsails/sdk-react` will be documented in this file.

## [Unreleased]

### Changed
- `ReputationBadge` (visual): the dispute segment now comes from the optional per-trade fields and carries its numbers, "83% disputed (5 of 6)": disputed trades out of trades completed or disputed. It is shown only when the node sends `disputedTrades`, `disputeBase` (above 0) and `disputeRateByTrade`, each within its limits; the percentage is computed from the two numbers shown and reads "<1%" or ">99%" instead of rounding to none or all. With no completed trade it shows only the numbers, "0 completed trades · 1 of 1 disputed". From a node without these fields it shows nothing about disputes. It no longer shows the older `disputeRate`, a ratio of two counters that could read above 100%; `disputeRate` itself is unchanged in the SDK contract.

### Fixed
- `useSailsCapabilities(participantId).registerFromWallet` now passes the `participantId` to `capabilities.registerFromWallet(wallet, participantId)`, which refuses (and registers nothing) when it is missing or when an existing canonical grant has an invalid expiry.

## [0.2.0] - 2026-09-17

### Changed
- Reconciled the React integration package with the current `@satsails/p2p-trading-sdk` public surface.
- Updated the SDK dependency range to `^0.2.0`.
- Aligned package metadata with the independently versioned `0.2.0` release.

### Fixed
- Corrected the useSailsLiquidity() offer-detail query type from the stale Offer contract to the SDK's current PublicOfferDetail return type.

### Removed
- Removed `hardhat` from runtime dependencies. Hardhat remains a legitimate development dependency of the repository's `contracts` workspace and is not required by `@satsails/sdk-react` at runtime.
