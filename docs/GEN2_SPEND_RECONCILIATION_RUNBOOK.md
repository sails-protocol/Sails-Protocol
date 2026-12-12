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

## Re-driving a spend

Any signer of the recorded spend calls the signature endpoint again (no kind needed). The node then:

1. sends the recorded transaction if the funding outpoint is unspent;
2. waits while the spend is unseen, or seen but not mined (`complete: false, sent: true`, plus `seen: true` once in the mempool);
3. once the spend is mined (1 confirmation), moves the escrow to `COMPLETED` or `REFUNDED` in one transaction with its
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

### A cooperative agreement during a dispute

The agreement closes the dispute without a ruling (status `RESOLVED`, `ruling` empty). Its escrow event carries no
dispute, so the settlement's reputation outcomes are **held** for a human decision instead of punishing either party.
List and decide them with the existing tool:

```
npx ts-node --transpile-only scripts/resolve-held-settlement-provenance.ts
npx ts-node --transpile-only scripts/resolve-held-settlement-provenance.ts --effect <id> --decision COOPERATIVE --decided-by <name> --evidence <text> --apply
```

## Known limits

- The escrow moves after 1 confirmation of the spend. A reorganization that removes a mined spend after that is not
  swept for Gen-2 yet. The recorded transaction stays the only valid spend, and re-broadcasting it is the recovery.
- A recorded spend that the network refuses for good (a defect) keeps the outpoint locked until reviewed code resolves it.
