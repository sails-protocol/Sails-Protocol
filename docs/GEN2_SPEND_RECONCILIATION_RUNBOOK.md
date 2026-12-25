# Gen-2 escrow spend: reconciliation runbook

Scope: `MULTISIG_TAPROOT` escrows (regtest only in this candidate). Code: `src/modules/open-settlement/gen2-spend.service.ts`.

## What the node records, and why nothing is edited by hand

| Record | When | Rule |
|---|---|---|
| `gen2_spend_plans` | before the first signature, once per (escrow, path, kind) | append-only; a config change never rebuilds it |
| `gen2_spend_signatures` | each checked signature | append-only |
| `gen2_spend_broadcasts` | the complete spend, before it is sent | append-only, one per escrow: it is the funding outpoint's only spend |

The tables refuse UPDATE, DELETE and TRUNCATE. **Never edit them, the escrow row or the dispute row by SQL.** A recorded
spend is a signed transaction: every case below either completes that same transaction or leaves the funds in the escrow.

## Close by the node

The settlement reconciler (the periodic tick, on by default, every `ESCROW_SETTLEMENT_RECONCILE_INTERVAL_MS`) closes a
Gen-2 escrow on its own: when the funding outpoint is spent by the recorded spend with 3 confirmations, it makes the
same move as step 3 below, recorded with the actor `system:gen2-close-reconciler`, and lists it in the report's
`gen2Closed`. It only reads the explorer: it never sends, so a recorded spend that the network no longer sees (for
example after a reorganization) stays waiting until a signer re-drives it. An outpoint spent by another transaction is
reported for manual review with the code `GEN2_FOREIGN_SPEND` and nothing moves. Each tick reads at most 50 escrows
within 15 s and resumes after the last one on the next tick.

## Re-driving a spend

Any signer of the recorded spend calls the signature endpoint again (no kind needed). The node then:

1. sends the recorded transaction if the funding outpoint is unspent;
2. waits while the spend is unseen, or seen with fewer than 3 confirmations (`complete: false, sent: true`, plus
   `seen: true` and `confirmations` once in the mempool): the escrow is waiting for confirmation;
3. once the spend has 3 confirmations, moves the escrow to `COMPLETED` or `REFUNDED` in one transaction with its
   escrow event. The trade, notifications and reputation follow that event.

The call is idempotent: after the move it changes nothing and sends nothing.

## Cases

| Seen | Meaning | Action |
|---|---|---|
| explorer timeout / unknown outcome | the send may or may not have reached the network | re-drive; the same transaction is re-sent |
| `complete: false, sent: true` | not in the mempool yet | re-drive later |
| `seen: true` | in the mempool, not mined | wait for a block, re-drive |
| `The network refused … recorded spend` | the node rejected the transaction; nothing moved | read the reason below |
| `spent by <txid>, not by its recorded spend` | the outpoint was spent by a transaction the parties signed outside the node | escalate; nothing moves automatically |
| `cannot become <status>: … not recorded or broadcast` | the escrow changed course before the spend was recorded | nothing was sent; the signers start the spend that the current status allows |

### When the network refuses the recorded spend

The escrow stays where it is. The outpoint stays locked to that one transaction.

- **Fee below the mempool minimum.** The fee was proposed from the network's estimate when the plan was recorded and is fixed with it. Re-drive when the mempool minimum drops.
- **No plan: estimate unavailable or above the limit.** A plan is proposed only from a usable 3-block estimate, and only when its fee is within the smaller of 25 sat/vB and 5% of the escrow, with the receiver's output above dust. Otherwise nothing is recorded or signed: request the spend again later. The limit is never raised automatically.
- **Missing inputs or non-final.** The funding was reorganized away. Wait until the funding is confirmed again, then re-drive.
- **Script or signature failure.** This should not happen: the node checks and finalizes against the recorded policy.
  Treat it as a defect and escalate with the escrow id, the plan id and the node's reject reason. Any way out needs
  reviewed code. It never comes from a manual database change.

### No cooperative agreement during a dispute

While an escrow is disputed the node accepts no cooperative spend: the request, a signature and the completion are each
refused with `409 GEN2_COOPERATIVE_SPEND_DISPUTED`, even for a signature given before the dispute. Only the ruling's spend
is accepted, and nothing is spent before the ruling.

One case still closes a dispute without a ruling: a cooperative spend that was already complete and recorded before the
dispute opened (sent, not yet seen on the network). It stays the outpoint's only spend; once it confirms, the dispute
closes as an agreement (status `RESOLVED`, `ruling` empty). Its escrow event carries no dispute, so the settlement's
reputation outcomes are **held** for a human decision instead of punishing either party. List and decide them with the
existing tool:

```
npx ts-node --transpile-only scripts/resolve-held-settlement-provenance.ts
npx ts-node --transpile-only scripts/resolve-held-settlement-provenance.ts --effect <id> --decision COOPERATIVE --decided-by <name> --evidence <text> --apply
```

## Known limits

- Network and flag: every Gen-2 operation on an escrow runs on regtest only, or on signet only when the node sets
  `GEN2_REHEARSAL_NETWORK=signet` with `MULTISIG_NETWORK=testnet` (testnet's address format, never the escrow's network).
  The node refuses to boot with `GEN2_REHEARSAL_NETWORK` set unless it is `signet`, with `MULTISIG_NETWORK=testnet` and
  `MOCK_ESCROW=false`.
  On signet, the explorer's genesis block must be the public signet's before any operation; otherwise nothing is done.
  An address never tells signet from testnet: proofs, destinations and recovery files name the network. `GEN2_TAPROOT_ESCROW` gates creation
  only, and creation also needs `MULTISIG_RELEASE_REORG_SWEEPER=true` (below; without it the node logs an error at
  boot and refuses new Gen-2 escrows): with it off, escrows already created keep their whole lifecycle (keys, proofs, deposit, destination, spend,
  reconciliation) under the same authorizations.
- The escrow moves after 3 confirmations of the spend. A reorganization before that leaves it open ("waiting for
  confirmation"): the recorded spend stays the only one, and it closes once that spend reaches 3 confirmations again.
- A reorganization after that is detected by the release reorg sweeper (`MULTISIG_RELEASE_REORG_SWEEPER`, off by
  default; required for Gen-2 creation). It is also what gives a refunded escrow's offer capacity back, once the refund
  is 3 deep. For a Gen-2 escrow whose payout falls back to the mempool, it records the payout as
  no longer confirmed (`REORGED_INVALIDATED`), logs a warning for manual review, and records `RECONFIRMED` once the
  payout is mined again. It never moves the escrow or authorizes another spend. The recorded transaction stays the
  outpoint's only valid spend, and re-broadcasting it (a re-drive) is the recovery. A Gen-1 (`MULTISIG`) refund that
  falls back to the mempool is recorded and flagged the same way; other Gen-1 payouts are not.
- A refunded escrow's offer capacity comes back only through this sweeper, which observes the refund again first (3 deep
  for Gen-2, the fee policy's confirmations for Gen-1). With the sweeper off, that capacity stays reserved, even if its
  evidence was already recorded. To resume, set `MULTISIG_RELEASE_REORG_SWEEPER=true` and restart the node: the next pass
  observes every refund still reserved and gives back what qualifies. No manual step.
  A refund already given back that shows up in another block with fewer confirmations than that is recorded
  (`REORGED_INVALIDATED`), logged for manual review, and blocks its Offer for new trades until an independent reviewer
  clears it; existing trades, refunds and exits are not affected. The check runs once per pass, within the reorg safety
  window, against one explorer: it is not a finality guarantee.
  While an Offer is blocked after such a release, the sweeper keeps following that refund's block. To unblock: the requester
  files the request, the next sweeper pass observes the refund again, and the reviewer executes within 15 minutes of that
  observation. Otherwise the unblock answers `E2520` and nothing changes: wait for the next pass and execute again. A request
  older than 24 hours no longer triggers new observations: file a new one. Keep `MULTISIG_RELEASE_REORG_SWEEP_INTERVAL_MS` well
  below 15 minutes (default 5) and the clocks of the database and of the node synchronized. The same steps clear a block left
  by a completed or split Gen-1 trade whose capacity was given back before migration `20261222130000`.
- A recorded spend that the network refuses for good (a defect) keeps the outpoint locked until reviewed code resolves it.
