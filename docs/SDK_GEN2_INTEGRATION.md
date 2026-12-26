# Gen-2 Bitcoin escrow integration: Sails Market and partner wallets

This guide describes the Gen-2 integration and its current evidence. **This guide publishes documentation only; the server on `main` is a regtest candidate (public signet only for a rehearsal, with an explicit setting); the Market journey and partner wallets are not yet validated end to end; not for mainnet or real funds.** Npm availability of the Gen-2 integration is also not established by this guide.

For the existing developer entry point, see the [SDK Integration Guide](SDK_GUIDE.md) and the [stable SDK contract](API_STABLE.md). For the settlement rules and operations, see the [commitment pair API](E25_COMMITMENT_PAIR_API.md) and [Gen-2 reconciliation runbook](GEN2_SPEND_RECONCILIATION_RUNBOOK.md).

## What each component does

Responsibilities in the target design, not an inventory of delivered features.

| Component | Responsibility |
| --- | --- |
| Sails Market or partner app | Shows the offer, role, escrow state and next action. Opens a compatible signer and resumes the same trade after signing or interruption. Does not receive the user's seed or private keys. |
| Sails P2P Trading SDK | Coordinates the workflow and validates the context of signing requests and responses. The common signing format is chain-neutral; Bitcoin-specific verification is separate. |
| Compatible wallet or external signer (O3) | Controls its own keys and verifies what the user is about to authorize. The O3 returns proofs or signatures; it does not broadcast Bitcoin transactions. |
| Sails node | Enforces the policy, records the deposit and authorized spend, and tracks settlement and reconciliation. The node does not generate the participant's private signing keys. |

A partner's ability to pay or receive Bitcoin is distinct from its ability to sign a Gen-2 escrow. The integration is designed so a wallet can use the SDK without rewriting its key vault or implementing Taproot just to connect. Two routes are planned: a wallet signs directly if its support has been verified, or hands the signing request to a compatible external signer. Both routes are intended paths, subject to proof for each wallet and SDK version. Neither is a claim of universal wallet or hardware compatibility.

## Path A: from the Sails Market

The following is the target interface. The existence of a server route or a standalone signer does not make the corresponding Market step available.

1. **Open a trade.** Show the terms, roles, network and escrow type before the user commits. A Gen-2 trade must not silently fall back to Gen-1.
2. **Register the escrow.** The signer derives its own keys. In the proposed v2 registration, the signer returns the necessary public leaf keys and proofs, not an account xpub, seed or private key. The node makes a deposit address available only after validating the required proofs and policy.
3. **Deposit and confirm payment.** Show the destination, network and amount. Distinguish a detected Bitcoin deposit, its confirmations and the parties' confirmation of a payment outside the protocol. The escrow is anchored to a specific funding output.
4. **Release or refund.** The signer checks the operation, beneficiary, full destination, amount and fee before displaying confirmation. Refuse a request with a network, policy, operation or destination mismatch. A successful signing response returns to the same escrow and signing round. Closing or cancelling the signer does not settle the trade.
5. **Handle a dispute or agreement.** One designated person decides the dispute. To execute that decision, the favored party and at least two of three execution signers must sign. The node checks the decision and the payout destination before it finalizes the spend; the operators' own signing tool does not check them yet. The execution signers do not vote on who is right. The interface should show each role's next action and distinguish an agreement from a ruling. The end-to-end interface for dispute execution has not been demonstrated.
6. **Resume or recover.** After an interruption, look up the current state instead of repeating a spend. For recovery without the Sails node, use the versioned recovery file and funding transaction with the original signing material in the signer, not in the Market. Recovering the same policy does not remove its signing requirements or establish that the funding output remains unspent.

**Acceptance:** a first-time tester starts from the Market and completes the journey through the interface, including an interruption and a return to the same trade. Record cooperative settlement, refund or dispute as separate cases, as applicable. Demonstrate recovery from a clean signer environment. A script or standalone signer test is useful component evidence, not Market acceptance.

## Path B: from a partner wallet or app

This section is a validation roadmap, not instructions for a published Gen-2 release.

A partner may use its own interface with the SDK or adopt an optional set of UI components when that kit is available and verified. Existing React hooks are not an end-to-end Gen-2 UI kit. Do not infer native mobile or hardware support from a web demonstration.

1. **Start with a target release (not yet published) and endpoint.** The integration must name the npm package version and the Sails node or test environment it supports. Use documented public exports; do not import private workspace modules from a partner app.
2. **Present and resume the negotiation.** Use the appropriate session and state to display the user's own escrow steps and next action. Do not infer a completed settlement from a signer response alone.
3. **Select a signing path before funding.** Use a compatible native signer only if it can meet the escrow policy, or use the proposed external-signing path. If neither is available, do not offer a deposit.
4. **Validate the round trip.** Match the response to the request, chain and network, escrow, round and operation. Refuse responses that belong to another trade or environment, and keep cancellation and interruption distinct from settlement. A link transport used internally by the Market does not become a public partner API just because it appears in repository code.
5. **Complete and recover.** Show the node's actual settlement state and provide the recovery instructions before funding. Keys remain in the signer or the user's wallet, never in the Market or the Sails node.

**Acceptance:** a developer unfamiliar with the implementation must be able to install the named release, integrate from public documentation and examples, then complete and recover an escrow without help from the Sails team or changes to their existing key vault. Include a wallet that does not sign Gen-2 natively to exercise the external path. If a UI kit is offered, demonstrate that path separately.

## Implementation and evidence map

| Piece | Evidence | Limit |
| --- | --- | --- |
| Gen-2 settlement server | [#955](https://github.com/sails-protocol/Sails-Protocol/pull/955) and the [reconciliation runbook](GEN2_SPEND_RECONCILIATION_RUNBOOK.md) | Integrated on `main` for regtest. Not a mainnet or an interface acceptance. |
| Chain-neutral signing format | [#949](https://github.com/sails-protocol/Sails-Protocol/pull/949) | Integrated in the SDK source. This is not evidence of a particular npm release or a complete Gen-2 partner connector. |
| Read the participant's steps and escrow policy | [#995](https://github.com/sails-protocol/Sails-Protocol/pull/995) | Integrated on `main` for regtest; resume through the interface is not proved. |
| Possession and destination operations in the SDK | [#995](https://github.com/sails-protocol/Sails-Protocol/pull/995) | Integrated in the SDK source. This is not evidence of an npm release or of external onboarding. |
| External signer page | [#964](https://github.com/sails-protocol/Sails-Protocol/pull/964) | Candidate change, not on `main`. The Market transport is internal; external onboarding is not proved. |
| Key registration without an account xpub | [#995](https://github.com/sails-protocol/Sails-Protocol/pull/995) | The node routes (`leaf-keys`, `leaf-key-round`) are on `main` for regtest. End-to-end proof is still missing. |
| V3 recovery file | [#995](https://github.com/sails-protocol/Sails-Protocol/pull/995) | The SDK source on `main` writes and opens it. End-to-end proof is still missing. |
| V3 trade terms with the signed payment window | [#998](https://github.com/sails-protocol/Sails-Protocol/pull/998) | Integrated on `main` for regtest. Gen-2 requires these terms. |
| Offer capacity returned by trade outcome | [#999](https://github.com/sails-protocol/Sails-Protocol/pull/999) | Integrated on `main` for regtest. |
| Market journey and independent partner onboarding | Acceptance criteria above | Do not describe either as complete without reproducible interface and recovery evidence. |

Document the exact revision, package version, network, and proof for each claimed path. A merge, an npm publication, a successful test, and availability in a live market are separate milestones. This guide does not authorize any of them.
