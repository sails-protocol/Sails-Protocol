# Commitment pair API (E25/E26, F4)

Before an escrow other than MOCK can be created, both parties of a trade sign a bilateral commitment pair: the trade
commitment (`TradeCommitmentV2`) and its arbitration commitment (`ArbitrationCommitmentV1`). This document is the HTTP
contract of that step. Objects, digests and refusal codes are those of `src/modules/open-p2p/trade-commitment.ts`,
`arbitration-commitment.ts` and `commitment-pair.service.ts`; the SDK mirrors them in
`packages/sails-sdk/src/modules/trade-commitment.ts` and `arbitration-commitment.ts`.

## Flow

```
accept the Offer (POST /v1/openp2p/trades, acceptedEnvelopeId)
  -> GET  /v1/openp2p/trades/:id/commitment-terms          either party: the node's canonical terms
  -> POST /v1/openp2p/trades/:id/commitment-pairs          taker: propose + sign
  -> GET  /v1/openp2p/trades/:id/commitment-pairs          either party: read the pairs of the trade
  -> POST /v1/openp2p/commitment-pairs/:pairId/sign        maker: sign -> COMMITTED
  -> POST /v1/settlement/escrow (MULTISIG)                  only with the COMMITTED pair
```

`POST /v1/openp2p/commitment-pairs/:pairId/withdraw` lets either party withdraw a pair before it is COMMITTED.

Every route but the public policy read requires a session (`requireAuth`), and only the trade's buyer or seller may use
it. Anyone else gets 404, as for a trade that does not exist. The role (`maker` = the Offer's owner, `taker` = the
counterparty) is derived from the session's key, never sent by the client. Writes require an `idempotencyKey`: the
same key and body return the pair as it is now; the same key with another body is refused.

## Roles and keys

Commitments are signed with each participant's identity key (Ed25519, `User.publicKey`) over the hex digest. Never a
Bitcoin key and never a PSBT. The client shows the terms and asks for explicit confirmation before it signs.

## GET /v1/openp2p/arbitration-policies/:rail (public)

`{ policy: ArbitrationPolicyV1, digest }`: the versioned arbitration policy the node uses for the rail. Immutable per
`policyVersion`. Each party keeps its own copy of the signed evidence; the node may host it, but it is not the only
source of it and does not guarantee recovery.

## GET /v1/openp2p/trades/:id/commitment-terms

The canonical terms for a new pair of this trade, anchored on the Offer revision the trade accepted:

```
{
  trade:        TradeCommitmentV2 without paymentDestinationDigest
  feePolicy:    FeePolicyV1 (the rail's PUBLISHED policy; feePolicyDigest is its digest)
  arbitration:  { commitment: ArbitrationCommitmentV1 without commitmentDigest, policy: ArbitrationPolicyV1 }
  offerEnvelope: the accepted signed Offer revision
}
```

- `proposedAt` is the database clock; `expiresAt` is 15 minutes later, or the revision's own expiry if earlier.
- The client adds `paymentDestinationDigest` (salted digest of the seller's payment instruction; the instruction and
  salt travel only on the parties' encrypted channel, never to the node), computes the trade digest, sets the
  arbitration commitment's `commitmentDigest` to it, and computes the arbitration digest.
- The client verifies before signing: the Offer revision's signature and terms, the fee policy digest, the arbitration
  policy digest, and that the amount and payment destination are the ones the user agreed to.

Refusals (409): `E25_RAIL_NOT_ENABLED`, `E25_OFFER_ENVELOPE_INVALID` (no accepted revision, or no longer the current
one), `E25_FEE_POLICY_NOT_PUBLISHED`.

## Payment destination on the encrypted chat (payment-destination-v1)

Before the buyer proposes, the seller sends the salt and payment instruction on the trade's existing encrypted chat; no
route carries them and the node never sees them in clear. The SDK builds and opens the message:

- `sealPaymentDestination(terms, salt, instruction, sellerKeypair)`: only the seller of this trade (on a SELL Offer, the
  maker). Inside the ciphertext the seller signs, with the identity key, the trade (`anchorRef`), the accepted revision
  (`offerEnvelopeDigest`) and the destination digest; the chat key alone cannot prove who wrote a message.
- `openPaymentDestination(terms, message, buyerKeypair)`: returns `{ salt, instruction }` or throws
  `PaymentDestinationRefused` with `UNREADABLE`, `MALFORMED`, `OTHER_TRADE`, `OLD_REVISION` or `NOT_FROM_SELLER`. The
  client blocks progress and explains it; there is no clear-text fallback.
- The buyer's `prepareCommitmentPair` binds the same salt and instruction into the V2 commitment. Before signing, the
  seller checks the proposed commitment with `verifyPaymentDestination` (`E25_PAYMENT_DESTINATION_MISMATCH` if it
  diverges).

## POST /v1/openp2p/trades/:id/commitment-pairs (taker)

```
{ idempotencyKey,
  trade:       { commitment: TradeCommitmentV2, declaredDigest, takerSignature },
  arbitration: { commitment: ArbitrationCommitmentV1, declaredDigest, takerSignature } }
```

The node supplies the arbitration policy itself; the commitment must carry its digest. Checked, besides every rule
of the pure verification: `commitmentVersion` 2; `anchorRef` is this trade; `offerEnvelopeDigest` is the accepted
revision; `network` is the node's (`MULTISIG_NETWORK`); `feePolicyVersionId` is the rail's live policy; `arbiterRef` is the node's configured ruling key;
`proposedAt` is not in the future and `expiresAt` is at most 15 minutes after it (database clock).
Returns 201 with the pair view: `{ pairId, anchorRef, state, executable, reason, commitmentDigest,
arbitrationCommitmentDigest }`.

## GET /v1/openp2p/trades/:id/commitment-pairs

The pairs of this trade, newest first: the pair view plus `trade`, `arbitration`, `policy`, `expiresAt` and
`signed: { maker, taker }`. The maker reads the proposed pair here, verifies it as above and signs.

## POST /v1/openp2p/commitment-pairs/:pairId/sign

`{ idempotencyKey, tradeSignature, arbitrationSignature }`. When both roles have signed before `expiresAt`, the pair is
COMMITTED and the escrow can be created.

Becoming COMMITTED reserves the trade amount on the Offer's capacity. The Offer's owner must have declared that
capacity; otherwise the transition is refused (`E25_OFFER_CAPACITY_NOT_CONFIGURED`), and an amount beyond what is left is
refused too (`E25_OFFER_CAPACITY_EXCEEDED`).

The declaration must be V2 (`sails-offer-capacity-v2`): it signs, besides the V1 fields, the `offerEnvelopeDigest` and
`offerRevision` of the Offer revision this pair accepted, and its `capacityTotal` must be exactly that revision's
`maxAmount`, in the Offer's asset. This is checked before the pair concludes; otherwise the signature is refused with
`E25_OFFER_CAPACITY_UNBOUND` and `details.field` one of `version` (a V1 declaration: no fallback), `offerRevision`,
`offerEnvelopeDigest` or `capacityTotal`, and nothing is written. The owner declares again on every new revision.
Declarations outside this flow are unchanged.

## POST /v1/openp2p/commitment-pairs/:pairId/withdraw

`{ idempotencyKey, proof }`: `proof` signs `withdrawProofDigest(commitmentDigest, arbitrationCommitmentDigest)`. Refused
once the pair is COMMITTED.

## Expiry

A pair not COMMITTED within 15 minutes cannot be completed (`E25_EXPIRED`): the parties fetch new terms and sign a new
pair. Expiry never affects a pair already COMMITTED.

## Republication

If the Offer's owner publishes a new revision before the pair is COMMITTED, the pending pair is refused
(`E25_OFFER_ENVELOPE_INVALID`, field `envelope.superseded`): the trade accepted an earlier revision. Going on needs a new
explicit acceptance of the new revision and new signatures; nothing signed is carried over. A COMMITTED pair is not
affected.

## Rail and arbiter

- The rail is MULTISIG, through the existing eligibility (Day 0 closed rails, deployment eligibility, the rail's proven
  arbitration capability). For now it is enabled only on regtest.
- A second BTC rail, MULTISIG_TAPROOT (Gen-2, regtest candidate), is used only when asked for by name
  (`GET .../commitment-terms?rail=MULTISIG_TAPROOT`, or `rail` in the proposed commitment) and only while
  `GEN2_TAPROOT_ESCROW=true` and `MULTISIG_RELEASE_REORG_SWEEPER=true` on regtest, or on the signet rehearsal (`GEN2_REHEARSAL_NETWORK=signet` with
  `MULTISIG_NETWORK=testnet`), where MULTISIG_TAPROOT is the only rail. BTC stays on MULTISIG by default; a rail that is not open is refused
  (`E25_RAIL_NOT_ENABLED`), never replaced by the other.
- The two rails sign different arbitration policies:
  - MULTISIG (`sails-arbitration-multisig-fixed-v1`): one arbiter key fixed in the escrow script.
  - MULTISIG_TAPROOT (`sails-arbitration-gen2-quorum-v1/<digest>`): one designated person decides the dispute (the
    ruling key, `arbiterRef`). To execute the decision, the favoured party and at least two of the three operators must
    sign; the operators do not vote on who is right. The node checks the decision and the destination before it
    finalizes the spend; the operators' own signing tool does not check them yet. The three operators
    are fixed by the policy version. `<digest>` is the SHA-256 of
    `sails-gen2-operator-set-v1`, then each operator's participant id and Ed25519 identity key in order, joined by 0x1F.
    The terms return the set in clear (`arbitration.operators`) so each party can check it. Each set is its own version:
    a change of operator applies to new pairs only, and an escrow's arbitrators are always those of the version its
    parties signed, never the node's current configuration. This policy is not served by the public route above.
  - Both use `FIXED_ARBITER_COMMITMENT`, which states only that the arbitration authority is fixed at commitment.
- MULTISIG_TAPROOT commits to a fee policy whose rate is exactly zero; a positive rate cannot be published for it, and a
  missing policy refuses the terms (`E25_FEE_POLICY_NOT_PUBLISHED`), never defaulting to zero.
- `arbiterRef` is the Ed25519 public key that verifies arbitration rulings (`ARBITER_RULING_PUBLIC_KEY`), not the
  Bitcoin co-signing key. Its private key never lives on the node. In production, an enabled rail without a valid key
  refuses to boot.
- On an escrow bound to a V2 pair, a ruling is accepted only from the arbiter whose registered key is the pair's
  `arbiterRef`: a correctly signed ruling from any other registered arbiter is refused (403). An external ruling signer
  must therefore sign with the key configured as `ARBITER_RULING_PUBLIC_KEY`.

## Storage

The pair keeps the canonical commitment object (`commitment_pairs.trade`) and its digest. A database CHECK binds the
commitment version to the arbitration domain tag: V1 (no `commitmentVersion`) only with `sails-trade-commitment-v1`, V2
only with `sails-trade-commitment-v2`; anything else is refused. Existing V1 pairs stay readable; the new flow never
falls back to V1.

## Refusal codes

All refusals are 409 with `code` (and `details.field` when one field is at fault). Body shape errors are 400; a trade or
pair the session is not a party to is 404.

- Trade commitment and pair (E25): `E25_RAIL_NOT_ENABLED`, `E25_COMMITMENT_VERSION_REQUIRED`, `E25_COMMITMENT_MISSING`,
  `E25_NONCANONICAL_FIELD`, `E25_DIGEST_MISMATCH`, `E25_ANCHOR_MISMATCH`, `E25_ANCHOR_NOT_ADMITTED`,
  `E25_ANCHOR_ALREADY_COMMITTED`, `E25_COMMITMENT_SUPERSEDED`, `E25_OFFER_ENVELOPE_INVALID`, `E25_OFFER_LIMITS_VIOLATED`,
  `E25_FEE_POLICY_NOT_PUBLISHED`, `E25_FEE_POLICY_DIGEST_MISMATCH`, `E25_PAYMENT_DESTINATION_MISMATCH`,
  `E25_SAME_PARTY`, `E25_NOT_A_PARTY`, `E25_SIGNATURE_INVALID`, `E25_ROLE_ALREADY_SIGNED`, `E25_EXPIRED`.
- Offer capacity, at COMMITTED: `E25_OFFER_CAPACITY_UNBOUND`, `E25_OFFER_CAPACITY_NOT_CONFIGURED`, `E25_OFFER_CAPACITY_BLOCKED`,
  `E25_OFFER_CAPACITY_EXCEEDED`, `E25_OFFER_CAPACITY_ANCHOR_RESERVED`.
- Arbitration commitment (E26): `E26_ARBITRATION_UNAVAILABLE`, `E26_CAPABILITY_INVALID`, `E26_CAPABILITY_UNPROVEN`,
  `E26_CAPABILITY_RAIL_MISMATCH`, `E26_ARBITER_REF_INVALID`, `E26_TERMS_REFUSED`, `E26_POLICY_DIGEST_MISMATCH`,
  `E26_COMMITMENT_BINDING_MISMATCH`, `E26_NONCANONICAL_FIELD`, `E26_DIGEST_MISMATCH`, `E26_SIGNATURE_INVALID`,
  `E26_COSIGNATURE_INCOMPLETE`, `E26_EQUIVOCATED`.
- Participants: `ROLE_CONFLICT` on terms, proposal and signature when the two parties, the holder of the ruling key and,
  on `MULTISIG_TAPROOT`, the three operators are not different participants, or no account holds that key there. A pair
  already proposed can still be withdrawn.
