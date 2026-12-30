# @sails/example-simple-wallet

> **Historical laboratory reference — not a current Gen-2 execution guide.** These examples preserve earlier SDK/provider experiments. Do not use them against production, pilot infrastructure, real funds or real wallet keys. No current end-to-end Gen-2 execution is proved here. Any separately approved reproduction uses disposable test identities and isolated infrastructure. See the [Gen-2 integration guide](../../docs/SDK_GEN2_INTEGRATION.md).

The dogfooding test for `@satsails/p2p-trading-sdk` (docs/TODO.md §25): the
canonical SDK golden-path integration, written using **only its public
API** — no reaching into this monorepo's internal services, no mocks.
It recorded an earlier golden-path exercise against a local Sails node; that path is not demonstrated on current main:

```
register (seller) → register (buyer) → publish offer → discover offer
  → open trade → chat → create + lock escrow → mark payment sent
  → release escrow
```

The question this answers: **can a developer integrate the SDK in under
15 minutes?** Read `src/index.ts` top to bottom — it's ~140 lines
including comments, uses 12 SDK methods, and needs nothing beyond what
`@satsails/p2p-trading-sdk`'s own types export.

This example records historical evidence about the **SDK path**. It does not implement a real
`WalletAdapter` or prove a wallet-owned signing/custody boundary. For
that separate proof, continue to
[`../wallet-integration`](../wallet-integration).

## Run it

1. Start a Sails node (from the repo root):
   ```
   npm run dev
   ```
2. In a second terminal, from the repo root:
   ```
   npm run build -w @satsails/p2p-trading-sdk
   npm run start -w @sails/example-simple-wallet
   ```

The original successful rehearsal was expected to print all 9 steps and finish with:
```
Done — full golden path completed using only @satsails/p2p-trading-sdk's public API.
```

Only in a separately approved isolated, disposable laboratory, set `SAILS_BASE_URL` for that test node. Do not use a live service or real-value wallet. The historical output does not prove current eligibility.

## What this is *not*

This is not a UI and it is not the real-wallet adapter reference. There's
no wallet screen, no wallet-owned signing adapter, no key storage, and no
error recovery beyond a single clear message pointing back at the
prerequisite. Real wallets (see
[`../wallet-integration`](../wallet-integration) for the canonical
`WalletAdapter` / signing-boundary proof and `packages/sails-ui` for a
full screen-by-screen integration) need those responsibilities in
addition to the SDK flow demonstrated here.

This example exists to show that the SDK's public surface alone is enough to
drive this historical golden-path flow. The script does not explicitly select MOCK; do not assume the current SDK or node selects it. Earlier MOCK evidence is not proof of real settlement or custody and does not authorize production use.

## A real finding from writing this

The first version of this example exposed a real pagination defect in
`liquidity.discover()`: only the cheapest 10 matching offers were reachable,
so the demo temporarily used an aggressively low offer price to guarantee
its freshly-published offer appeared in the first result set.

That limitation is **historical, not current API truth**. The current SDK
accepts optional `limit` / `offset`, and `discover()` returns pagination
metadata (`total` / `hasMore`) together with the offers. A caller should use
that pagination contract rather than rely on offer pricing to force an item
into the first page.

The low demo price may still be useful for deterministic local fixtures, but
it is no longer a required workaround for a missing pagination capability.
See `docs/API_STABLE.md` and `packages/sails-sdk/src/modules/liquidity.ts` for
the current contract.
