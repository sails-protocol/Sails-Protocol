# TradeCommitmentV3: the payment window in the signed terms (specification)

> Status: implemented on a local candidate (Gen-2 rail, regtest). V2 (`docs/TRADE_COMMITMENT_V2.md`) is unchanged and
> stays the format of every other rail.

## 1. Purpose

On the policy escrow rail (`MULTISIG_TAPROOT`) the buyer pays the seller outside the protocol after the deposit is
locked. V3 puts the time the buyer has for that payment, the **payment window**, inside the terms both parties sign, so
no side can change it afterwards and the node derives every deadline from signed data and recorded facts only.

The window never moves BTC and never closes access to a dispute. Its only effect is a guard on the seller's cooperative
refund signature (section 5).

## 2. Format

- **Version.** `commitmentVersion: 3` (the JSON number). It has exactly the V2 keys plus `paymentWindowMinutes`. Any
  missing or extra key is refused.
- **`paymentWindowMinutes`.** An integer from 15 to 120 (JSON number). `"30"`, `30.5`, `14`, `121` and `0` are refused
  (`E25_NONCANONICAL_FIELD`, field `paymentWindowMinutes`). When the node prepares the terms it proposes **30**.
- **Canonical bytes.** UTF-8 of these elements joined by `\x1f`, in order:
  1. the domain tag `sails-trade-commitment-v3`;
  2. the 17 V1 fields in their V1 order;
  3. `paymentDestinationDigest`;
  4. `paymentWindowMinutes` as decimal text.

  `commitmentVersion` is not a byte of the preimage: the domain tag is the version.
- **Digest and signatures.** `sha256(canonical bytes)`, signed by both parties with Ed25519, as in V1 and V2.
- **Arbitration commitment.** Its `commitmentDomainTag` must be `sails-trade-commitment-v3` for a V3 trade.
- **What V3 shares with V2.** A V3 commitment carries the payment-destination digest, so everything that requires the
  destination binding of V2 also accepts V3: `isTradeCommitmentV2` is true for V3. `isTradeCommitmentV3` tells V3 apart.
- **Exports.** Node and SDK each export the same names, from independent code:
  - `TRADE_COMMITMENT_V3_DOMAIN_TAG`;
  - `PAYMENT_WINDOW_MIN_MINUTES` (15), `PAYMENT_WINDOW_MAX_MINUTES` (120), `DEFAULT_PAYMENT_WINDOW_MINUTES` (30);
  - `PAYMENT_WINDOW_RAILS` (`['MULTISIG_TAPROOT']`);
  - `isTradeCommitmentV3` and the type `TradeCommitmentV3`.

## 3. Version policy (no silent fallback)

- On a rail in `PAYMENT_WINDOW_RAILS` the commitment **must** be V3. Otherwise the result is
  `E25_COMMITMENT_VERSION_REQUIRED` (field `commitmentVersion`). This applies in four places:
  - the SDK's `checkCommitmentVersionPolicy`, before signing;
  - the node's pair proposal;
  - escrow creation, under the pair lock;
  - a Gen-2 escrow on a V1 or V2 pair, which is refused with 409 **before** the escrow and its deposit address exist.

  The parties sign new terms; nothing is converted to V2.
- On every other rail the node proposes and accepts V2, unchanged. A V3 proposal there is refused with the same code.
- An SDK that knows only V2 refuses a V3 proposal as an unknown version: it never signs while ignoring a field.

## 4. The window, derived

The node stores no deadline. It derives the window from recorded facts and the database clock:

| Element | Value |
|---|---|
| Start | The later `createdAt` of the two payout-address authorizations (buyer and seller) for the bound deposit (`txLockId`/`txLockVout`). An authorization for another output does not count. |
| End | Start + `paymentWindowMinutes`. |
| Open | Escrow `FUNDS_LOCKED`, funding not uncertain (no unreconfirmed reorg), and database clock < end. |
| None | V1/V2 terms, a missing authorization, or no bound deposit. |

A reorg that makes the funding uncertain closes nothing and does not move the start. While it lasts the window is not
open; once the funding is reconfirmed the original end applies again.

## 5. The guard

While the window is open, a signature of the **seller** on the cooperative refund is refused (409
`GEN2_PAYMENT_WINDOW_OPEN`, details `{ endsAt }`), unless the buyer already signed that refund. The check runs under the
escrow's lock, together with the existing refund rule, so an authorization or a buyer signature recorded first is seen.

The following are never guarded by time:
- the buyer's signatures;
- the release;
- the payment mark (a late mark is accepted);
- the dispute.

## 6. What the steps expose

`GET /v1/settlement/gen2/escrows/:id/steps` adds two optional fields (additive).

**`deadlines`.** It is `{ windowMinutes, windowStartsAt, windowEndsAt, windowOpen }`, or `null` without a window.

**`allowed`.** It is `{ canPay, canMark, canRequestRefund, canSignRefund, canDispute }`:

| Field | True when |
|---|---|
| `canPay` | The funding is certain, both destinations exist, nothing is broadcast, no refund signature is recorded, and the window is open (or there is no window). |
| `canRequestRefund` | A refund is possible and the window is not open. |
| `canSignRefund` | Like `canRequestRefund`, or the buyer already signed the refund. |
| `canDispute` | The escrow is `FUNDS_LOCKED`, `PAYMENT_PENDING` or `EXPIRED`, and no spend was seen on the network. |

## 7. Conformance vectors

`conformance/vectors/sails-trade-commitment-v3.vectors.json` holds the golden V3 commitment and its digest
(`f4dafa21…b96f`). Its negatives are:
- the window changed after signing;
- V3 fields under the V2 tag;
- V3 without the window field;
- the refused and accepted window values.

The node test (`tests/tradeCommitmentV3.test.ts`) and the SDK test (`packages/sails-sdk/tests/trade-commitment-v3.test.ts`)
must produce the same digest. The V2 vectors file is unchanged.

## 8. Storage, upgrade and rollback

The pair already stores the commitment as JSON. The only change is the database CHECK that binds a pair's version to its
arbitration domain tag (`commitment_pairs_k4_binding_check`). Migration `20261219120000_commitment_pairs_v3_tag` adds one
arm: version 3 with tag `sails-trade-commitment-v3`.
- The V1 and V2 combinations accepted before stay exactly the same.
- A wrong pairing is still refused: V3 with the V2 tag, V2 with the V3 tag, V1 with the V3 tag, an unknown version, or
  the version as a string.
- No column is added, no row is rewritten, and nothing is backfilled.

**Upgrade order.** Apply the migration, then start the new node.
- A previous node keeps working on the migrated database: it never writes V3, and every V1/V2 row and write stays valid.
- A new node on a database **without** the migration cannot store a V3 pair: the database refuses it, and Gen-2 escrow
  creation is then impossible. It is never a silent fallback to V2.

**Rollback limit.** Before any V3 pair exists, the previous CHECK can be restored by hand (the reversal note in the
migration). Once a V3 pair exists, restoring the previous CHECK is **refused** by the database: it validates every row,
and the V3 pairs fail it. Those pairs are the signed terms of real trades. They are not deleted or rewritten to make a
rollback pass.

**Going back to the previous node is not a safe rollback** while V3 escrows are open. The previous node starts on the
migrated database and keeps serving V1/V2, but it refuses every V3 pair as an unknown version and does not read the
window: it stops applying the guard of section 5, so the seller's refund signature is no longer held back while the
buyer can still pay.
- Before any shared upgrade, the recovery plan must keep that guard in place for open V3 escrows.
- The preferred way back is forward: fix and redeploy a node that reads V3, keeping the migration.
- Restoring the pre-upgrade backup is a last resort. It loses everything recorded after the backup, including V3
  trades, and is acceptable only with an explicit plan for that loss and for reconciling the operations that happened
  after it (deposits, signatures and spends already on chain).

## 8.1 `Escrow.expiresAt` on the Gen-2 rail

`Escrow.expiresAt` (lock time + `timelockHours`, 24 h by default) is still written at lock for every rail, and the SDK
still returns it unchanged. On the Gen-2 rail (`MULTISIG_TAPROOT`) it has no effect:
- it is **not** the clock of the payment window (section 4 derives the window; nothing reads `expiresAt` for it);
- it moves no BTC: the expiry sweeper skips Gen-2 escrows;
- it changes no state and does not close access to a dispute;
- it is not used to show a deadline on screen.

The previous rails and the SDK field are unchanged. On those rails the optional expiry sweeper
(`ESCROW_TIMELOCK_SWEEPER`, off by default) still acts on `expiresAt` as before.

## 9. Not covered yet

- **Persisted guidance and confirmation times.** The time of the payment mark, the due time of the release guidance
  and the buyer's receipt confirmation need new columns. They are designed separately and not implemented. Until then
  the node never deduces the mark time from another field, and no screen offers those states.
- **Choice of the window by the offer.** The node always proposes 30. A different value would need a field in the
  signed offer, which is a change to the offer envelope. The protocol accepts any signed value from 15 to 120.
