# ADR-008: Portable identity, social data and market ownership recovery

**Status:** Accepted as architectural direction (2026-11-23). **Not implemented.** Each part ships in its own pull request, with tests, mutation checks and review by commit. Amended on 2026-12-28 by the addendum at the end of this record, on restoring the same identity, which prevails on the points of its table. Diagrams: [SYSTEM_DESIGN.md section 14.5](../SYSTEM_DESIGN.md). Market Spaces: [README](../architecture/MARKET_SPACES/README.md).

## Context
Sails separates four roles:
- **Pears** carries messages;
- **Pubky** identifies the user and authorizes devices;
- the **Sails node and SDK** record and verify;
- the **wallet** moves funds.

Today only the Sails participant key, the client escrow keys and the node exist in code. Pubky is used only in experiments; prototypes are a source of test vectors and are not merged. This record decides how a user recovers access to social data, market administration and funds without new mandatory seeds or backups.

## Decision

### 1. Three separate mechanisms
| Domain | Mechanism |
| --- | --- |
| Social data (contacts, groups, favorites) | **First release: kept on the device only.** Later, once a signer that delivers scoped encryption keys (the `e` action) has been verified on real devices: an encrypted record in `/priv/` under a key for one versioned file, never a directory or `/`. |
| Market ownership | A **recovery authority** declared by the owner, which authorizes a **new** participant key. The old key is never reused or stored off the device. |
| Funds and escrow | Client escrow keys go in an encrypted local backup, requested **only while an escrow is open**. They are isolated from the other two mechanisms. |

### 2. Market ownership record
- Ownership is a chain of signed revisions. The market identifier is the hash of the signed genesis.
- A node's database row is a cache of the chain, never its source.
- Revisions follow the existing signed offer envelope pattern: owner, identifier, revision and content digest are unique together, and the highest revision wins.
- Two valid revisions with the same number **freeze** the market until the owner resolves them.
- Administrators act only inside a scope and validity signed by the owner. They never sign revisions, never delegate further and never transfer the market.
- Payment for activation never makes anyone the owner.

### 3. Recovery authority
- **Declaration.** The owner's current key signs a `recovery-authority` revision `{members, k, delayDays, scope: "market-ownership"}`.
  - Default: **1 of 1, the owner's own Pubky identity held in their signer.**
  - Optional: k of n members, offered when the market is created.
- **Scope.** A `recovery` revision (domain `sails-market-recovery-v1`) can only move ownership to a new key or change administrators. It never touches funds, escrow, fees, disputes or the economic identity.
- **Binding of the new key.** A recovery is valid only if all of the following hold:
  - the grant's issuer equals the declared Pubky identity;
  - the grant comes directly from the root; child grants are refused;
  - its capability names exactly `/pub/sails/v1/bindings/<new key>`;
  - it has not expired;
  - its signature verifies offline under the domain `sails-recovery-binding-v1`.
- **Delay.** `d = 7 days` is the **minimum security period**, not a promise of recovery within 7 days: if the host is unavailable or refuses, the recovery stays blocked. The same delay applies to a normal transfer signed by the current key, and to removing or changing the recovery authority, while an authority is named.
- **Concurrent recoveries.** Two pending recoveries cancel each other and freeze the market. The owner is notified, and a new recovery restarts the delay.

### 4. When a recovery takes effect
- **The market's host decides.** The host records the recovery in an append-only log (no update or delete) and uses the clock of its database, not that of the application process. The recovery takes effect at **host receipt + d**, if no veto was received by the host before then. A time signed by the new key never counts, and a recovery that has taken effect is final.
- **A veto** signed by the current key cancels the recovery permanently. It may reach the host by any channel, including relayed from the owner's homeserver.
- **The owner's homeserver is a transparency mirror only.** It shows the pending recovery so that the owner and others notice. It is not a source of time or of "no veto": whoever controls the Pubky root can delete files there, and its timestamps are unsigned. A recovery present only on the homeserver never takes effect.
- **A third-party SDK** checks the signatures and the binding itself. For timing and the absence of a veto it accepts the host's verdict for that host's market. It refuses and flags a recovery declared effective before its own first sighting + d, or one declared despite a veto it saw. For an ownership change that took effect less than d ago, the SDK shows a "recent ownership change" notice with the timeline instead of accepting it silently. Refusing means not recognizing the new owner for privileged actions and flagging it, while the market keeps running on the host; different clients may therefore see different states, which is the expected signal of a dishonest host.

### 5. User journey
| Moment | Actions | Secrets to keep |
| --- | --- | --- |
| Activate | 2: open the wallet; scan the code with the signer and approve | The signer's own recovery; the wallet seed |
| Open an escrow without a backup | 1: save the escrow backup. If the user declines and later loses the device, that escrow goes to dispute, with no guarantee | That backup, while the escrow is open |
| Lose the device | 3: restore the signer; scan; approve. Market administration can return no earlier than 7 days later, if the old device does not object and the host cooperates; the market keeps working meanwhile | As above |
| Change wallet | Same as losing the device | As above |
| Lose everything | None | Identity, markets (unless k of n is configured), contacts and reputation are lost; funds depend only on the wallet seed; open escrows resolve by dispute |

**What the product states:**
- the recovered key is a new economic identity; reputation does not move in the first release;
- approve bindings only inside the Sails app; revoking in the signer does not cancel a recovery in progress;
- contacts stay on this device in the first release.

Notifications of a pending recovery go to more than one channel. None of this copy appears before the corresponding part is implemented and approved.

## Accepted residual risks (first release)
- Whoever controls the owner's Pubky identity and is not vetoed within d takes over the market. This is inherent: that identity is the recovery authority the owner chose. Notifications on more than one channel and the optional k of n reduce it.
- The market depends on its host. A host that refuses to record a recovery blocks it: denial of service, never theft. The remedy is host migration, which is not implemented yet.
- A host colluding with the holder of the Pubky root can ignore a veto that only it received.
- A binding approved through phishing in the signer starts a recovery. Only a veto stops it.
- A client that never saw a pending recovery cannot detect early effect.
- Data is not moved automatically between hosts.
- Once scoped keys are used for social data, they are permanent for content already written.

## Alternatives rejected
- **Storing the participant key encrypted under a permanent scoped key.** A device or app that once held that key could recover the participant key forever.
- **Effect by timeout when one source is missing.** A missing source cannot prove the absence of a veto.
- **Requiring a backup file for social data.** This is disproportionate for data that carries no authority.
- **A public time anchor in the first release.** It costs a fee per fact and needs indexing. Reconsider only if liveness against a refusing host is required.

## Consequences
- **Market Spaces:** the first PR gains the append-only ownership revisions and their verification, and administrator membership becomes a projection. In the second PR, invites and member approval become signed administrative actions. The SDK PR adds only signing and verification helpers.
- **No migration, merge or deployment follows automatically from this record.**

## Addendum: recovering the same identity from a user-held reserve (2026-12-28)

**Status: accepted as text (2026-12-28).** Not implemented. It authorizes no code, migration, dependency, deployment or real funds. Where the table "What changes in the text above" differs from the decision above, this addendum prevails; everything else above applies unchanged.

**In short:** recovering an identity does not recover an escrow or a wallet. The absence of a reserve never prevents an exit from an escrow.

The decision above covers a user who lost the participant key: a recovery authority names a **new** key. It leaves out the user who still holds a copy of the key under their own control. This addendum adds that case. It does not replace the first one.

### Two paths, never mixed

| | Restore (this addendum) | Succeed (sections 2 to 4 above, unchanged) |
| --- | --- | --- |
| When | The user holds a valid reserve | No valid reserve |
| Participant key | The same | A new one |
| Reputation and history | Continue: the node sees the same key | Do not move in the first release |
| Market ownership | Nothing to transfer | Moves to the new key after `d = 7 days`, subject to veto |
| Delay and veto | None: no authority changes hands | As above |
| Depends on a node, host or signer | No | Yes |

A user without a reserve and without a declared recovery authority recovers neither the identity nor its markets.

### Rules

1. **What a reserve is.** Either the words the identity key is derived from, or an encrypted file holding that key, opened with its own password. It is under the user's control and works without the node that hosts the account. One of the two is enough; nobody is required to keep both.
2. **What a reserve is not.** A passkey, a synchronized passkey, a second device and a copy kept by a node make access easier. None of them counts as a reserve, because each can disappear without the user's action or depends on a third party.
3. **Tested, not only created.** A reserve counts only after the user has used it: all the words typed again, in order, or the saved file chosen from disk and opened with its password. The public key obtained must equal the one of the authenticated session, never one read from the file itself. Confirming a few of the words is not a test. The test runs locally, in an isolated identity flow: the words, the file's password and the opened key never reach the network origin of the Market page, a node or an AI service. Creating a reserve and restoring from one follow the same rule for the words and the file's password. Changing the file's password or the identity key ends the tested state.
4. **Before the first trade with funds.** The client asks for a tested reserve before the user enters a trade with funds, whatever the amount. It asks again only if the tested state has ended. Restoring the identity on a device without its data counts as a test of the form used. A signer has its own reserve and its own test. This is a rule of the application. The node cannot know whether a reserve exists, and no text may suggest that it does.
5. **Never a condition to leave.** The absence of a reserve never prevents an exit. A missing, untested or lost reserve never blocks releasing, refunding, disputing or recovering an escrow that already exists, nor reading its state.
6. **No key to funds.** The identity reserve contains no escrow key, wallet seed or signer secret, and none can be derived from it. Section 1 still applies: funds have their own backup. Recovering an identity recovers neither an escrow nor a wallet: it does not restore the keys of an open escrow or the user's balance, and the client says so.
7. **Identity, wallet and signer stay distinct:**

| | Proves or does | Its secret | Its reserve |
| --- | --- | --- | --- |
| Identity | Who acts in Sails: signs in, signs offers and terms, carries reputation | Participant key | This addendum |
| Wallet | Holds and sends the user's own balance | Wallet seed | The wallet's own |
| Signer | Signs the spends of an escrow, offline from the market page | Funds root and the data of each escrow | The signer's own, plus the recovery file of each escrow |

   Connecting a wallet is not signing in, and signing in is not consent to move funds. The Market never asks for the words of a wallet or of the signer, and the signer refuses the identity's words as a funds root when it knows that identity's public key. This prevents a mistake; it does not protect against an altered page. The Market's own wallet and the signer may share one funds root; the identity never shares it.
8. **No other way back.** E-mail, support and an operator cannot return an identity. Nobody but the user holds the key in clear. No outside provider is required to recover.
9. **Failure is not absence.** A lookup that fails never reads as "no account". Restoring never creates an account and never overwrites another identity saved in the same browser.
10. **Accounts that sign rulings are out of scope.** An arbiter's participant key is also its ruling key. Until its own decision, the client offers no identity reserve, restore or node copy for such an account.

### Optional encrypted copy on a node

Allowed as a convenience, off until the user turns it on, and implemented only after its own review. It never counts as a reserve.

- The node stores the encrypted bytes, a version, an opaque identifier and the credential's public key. It never receives the key in clear, words, a password, or the output of a passkey.
- Nothing in the copy can be opened by guessing a password offline: a lock based on a password is never sent.
- The node hands the copy over only after verifying a signature of the credential over its own fresh challenge, and answers every refusal the same way.
- The user can download it, delete it and take it to another operator. Deleting is a request: the user cannot prove that a node kept no copy.
- The client refuses a copy older than the newest it has seen. A new device has no such memory, so it shows the copy's date.

This does not reopen the rejected alternative "storing the participant key encrypted under a permanent scoped key". That alternative gave a device or application a lasting key without the user's action. The residual risk is related, and is stated below.

### What changes in the text above

| Text above | Reading with this addendum |
| --- | --- |
| Context: "without new mandatory seeds or backups" | Still true for browsing, signing in and social data. A tested identity reserve becomes necessary before the first trade with funds |
| Section 1: "The old key is never reused or stored off the device" | Applies to market ownership recovery by an authority. The user may keep a reserve of the current key |
| Section 5, "Lose the device" | With a reserve: restore the same identity, with no delay. Without one: as written |
| Section 5, "Lose everything" | Unchanged. "Everything" includes the reserve |
| "The recovered key is a new economic identity" | Applies to succession. A restored key is the same identity |

Sections 2, 3 and 4 do not change.

### Accepted residual risks

- **Whoever obtains the words, or the file and its password, is the user** for sign-in, offers and terms. No delay or veto protects against it, because no authority changes hands. It gives no escrow key, wallet seed or signer secret, but it can do whatever a node accepts from a signed-in session. Each rail must show what that can reach before it accepts real funds.
- **There is no replacement of an exposed identity key in the first release.** The user can only stop using that identity. Succession covers market ownership alone, and it does not help against someone who holds a copy of the current key: that person can veto it, and can also sign a transfer, which waits `d` only while a recovery authority is named.
- **Old copies stay valid.** Removing a passkey or changing a password does not close a file or node copy made before. Whoever once held the copy and the means to open it must be treated as holding the key.
- **A stolen file can be tried offline.** Its protection is the strength of its password.
- **An identity created before words existed** can only have a file as its reserve.
- **A tested reserve can be lost afterwards.** The client shows the date of the test, not a guarantee.

### Evidence required before release

- the same identity restored on a clean device, from words and from the file, with the original node unavailable during the local step, and then accepted by the server with its reputation and open trades;
- the derivation reproduced by two independent libraries from the published test values;
- refused: a wrong word, a changed order, an altered file, a file of another type, a key that does not match the session;
- a trade with funds not started without a tested reserve, and every exit of an existing escrow working without one;
- an arbiter's account offered no form of reserve;
- an identity restored while it has an open escrow: the screen says that the escrow's keys did not come back;
- the file's password changed: the test asked for again before the next trade with funds, and no exit blocked;
- no secret in requests, logs or error reports, and none readable from the network origin of the Market page;
- a second identity in the same browser never overwritten, and a failed lookup never shown as absence;
- for the node copy: replay of a challenge, an older copy offered, the same answer to every refusal, deletion, and the browser on real devices;
- before each rail accepts real funds: the removal of a node copy, the succession with its delay and veto, and what a signed-in session can reach on that rail.

### Still open, each with its own decision

- replacing an exposed identity key while keeping reputation;
- moving a reputation to a new identity;
- recovery across operators that do not share accounts;
- how an arbiter keeps its participant key, which is also its ruling key (rule 10 applies until then);
- the date and scope of the optional node copy;
- where the identity key is kept and used with real funds. This addendum does not decide it, and nothing here allows a weaker place than that decision sets.

Any code needs an independent Gatekeeper review and its own CTO authorization on the exact commit.
