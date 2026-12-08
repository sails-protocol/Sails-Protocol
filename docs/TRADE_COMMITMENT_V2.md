# TradeCommitmentV2 and PaymentDestinationDigestV1 (specification)

Status: specification only. Nothing in this document is implemented or activated yet; the implementation follows in
separate, small changes. Golden vectors: `conformance/vectors/sails-trade-commitment-v2.vectors.json`.

## 1. Purpose

A trade commitment (`TradeCommitmentV1`) binds both parties to the economic terms of a trade. It does not bind them to
**where the buyer pays**. TradeCommitmentV2 adds one field, `paymentDestinationDigest`: a salted hash of the seller's
payment instruction, signed by both parties together with every V1 field. The instruction itself never enters the
protocol; the node stores only the digest.

The digest proves that a payment instruction shown later is the one both parties committed to. It does **not** prove
that the destination belongs to the seller; that is a separate check (seller authorization and account binding at
admission), out of scope here.

## 2. TradeCommitmentV2

- **Version.** A V2 object carries `commitmentVersion: 2`. An object without `commitmentVersion` is V1 and must have
  exactly the V1 keys; `commitmentVersion: 2` must have exactly the V2 keys; any other value is refused. A V2 field is
  never read, accepted or signed as part of a V1 commitment, and a V1 commitment is never verified as V2.
- **Keys.** The 17 V1 keys, plus `commitmentVersion` and `paymentDestinationDigest`. Every V1 field keeps exactly its V1
  validation.
- **Strict encodings.** `commitmentVersion` is the JSON number `2` (an integer); the string `"2"`, any other number, and
  any other type are refused. `paymentDestinationDigest` is exactly 64 lowercase hex characters; uppercase or any other
  length is refused, never normalized.
- **Canonical bytes.** UTF-8 of the following elements joined by `\x1f`, in this order: the domain tag
  `sails-trade-commitment-v2`, the 17 V1 fields in their V1 order (`offerRevision` as a decimal integer), then
  `paymentDestinationDigest`. As in V1 this is unambiguous because every field is validated and none can contain a
  control character. `commitmentVersion` is not a byte of the preimage: the domain tag is the version.
- **Digest.** `sha256(canonical bytes)`, hex; signed by both parties with Ed25519, exactly as V1.
- **Arbitration commitment.** It keeps its own version and domain. Its `commitmentDomainTag` must equal the domain tag of
  the trade commitment it references: `sails-trade-commitment-v1` for a V1 trade, `sails-trade-commitment-v2` for a V2
  trade (today it must equal the V1 tag; the implementation selects the tag by the trade's version).

### Version policy (no downgrade)

V1 stays valid for the pairs it already covers, so a new trade must not be able to fall back to V1 to escape the
destination binding:

- A commitment whose `paymentMethod` has a remote destination (`PIX`, `TED`, `BANK_TRANSFER`, `CRYPTO_DIRECT`,
  `LIGHTNING_DIRECT`) must be V2. The node refuses a new V1 proposal with such a method, and the buyer's SDK refuses to
  sign one.
- An SDK that knows only V1 refuses a V2 proposal as an unknown version; it never signs while ignoring fields it does
  not understand.
- A per-offer minimum (an offer declaring the lowest commitment version it accepts) would need a change to the signed
  offer envelope; it is an open decision, not part of this specification.

## 3. PaymentDestinationDigestV1

- **Instruction.** `{ method, fields }`. `method` is the commitment's `paymentMethod`; `fields` is an object of strings,
  with a fixed schema per method (section 4). An unknown method, a missing or extra field, or a non-string value is
  refused, never normalized.
- **Preimage.** The concatenation of four length-prefixed elements, each as a 4-byte big-endian unsigned length followed
  by its bytes:
  1. the domain tag `sails-payment-destination-v1` (UTF-8);
  2. the salt (32 raw bytes);
  3. `method` (UTF-8);
  4. `canonicalJson(fields)` (UTF-8; sorted keys, no whitespace; the same function used for fee policies).

  Length prefixes make the encoding injective: moving bytes from one element to another always changes the preimage.
- **Digest.** `sha256(preimage)`, hex.

## 4. Instruction schemas (v1)

| method | fields | rule |
|---|---|---|
| `PIX` | `keyType`, `key` | `keyType` one of `CPF`, `CNPJ`, `EMAIL`, `PHONE`, `EVP`; `key` in that type's canonical form (digits only for CPF/CNPJ, lowercase for EMAIL, E.164 for PHONE, lowercase UUID for EVP) |
| `TED`, `BANK_TRANSFER` | `bankCode`, `branch`, `account`, `accountType`, `holderTaxId` | digits only, no separators; `accountType` one of `CHECKING`, `SAVINGS`, `PAYMENT` |
| `CRYPTO_DIRECT` | `network`, `address` | `network` in the protocol's network form; `address` valid for that network, in its single canonical form: bech32/bech32m all lowercase; base58 exactly as encoded (case is significant); EVM `0x` followed by 40 lowercase hex characters (never the mixed-case checksum form). Networks with no canonical form listed here are refused until one is defined (open decision) |
| `LIGHTNING_DIRECT` | `lightningAddress` | lowercase `user@domain` |

`CASH` and `OTHER` have no remote destination to commit to. A V2 commitment with either method is **refused** until a
schema is decided; V1 commitments with these methods are unchanged. (Open decision.)

The holder's name is deliberately not a field: it is personal data, not needed to verify the destination.

## 5. The salt

- 32 bytes from a cryptographically secure generator (`crypto.randomBytes(32)` / `getRandomValues`); never derived from
  an id, a timestamp, a key, or `Math.random`. On the wire it is exactly 64 lowercase hex characters; any other form is
  refused.
- **Seller** means the party who receives the fiat payment, derived from the commitment's `side`: `SELL` → the maker,
  `BUY` → the taker.
- The seller generates the salt at proposal time and sends `(salt, instruction)` to the buyer over the trade's
  encrypted party-to-party channel. Both parties keep the pair in client state and in the SDK backup.
- The instruction is personal data (a PIX key may be a tax id; `holderTaxId` is one), so the SDK backup that holds
  `(salt, instruction)` is encrypted, never stored in the clear.
- The node stores only `paymentDestinationDigest`, never the salt or the instruction.
- **Loss.** If at least one party still has `(salt, instruction)`, the destination remains verifiable. If both lose it,
  the destination is "not verifiable": a documented fail-closed outcome, with no server copy and no fallback
  derivation. In a dispute this counts as missing evidence, never as evidence for either party.
- **Never exposed.** The salt and the instruction never appear in a log, an error message, an event, or an API
  response, except where a verification step requires the party to submit them.

## 6. Verification points

1. **Proposal and signing.** The pair accepts V2; it stores the version and the digest. V1 remains accepted only under
   the version policy above.
2. **Buyer, before paying.** The buyer's SDK checks the received `(salt, instruction)` against the signed
   `paymentDestinationDigest` before it shows the instruction to the buyer; an instruction that does not match is never
   shown as the destination to pay.
3. **Payment confirmation.** A party that presents `(salt, instruction)` has it checked against the pair's
   `paymentDestinationDigest`; a mismatch is refused with a stable code.
4. **Dispute.** The same check on `(salt, instruction)` submitted as evidence; a mismatch is refused, and a destination
   both parties lost is recorded as not verifiable.

At confirmation and in a dispute the node receives `(salt, instruction)` only to check it: it recomputes the digest in
memory, compares it with the pair's, and answers only `ok` or `refused`. It never persists, logs, echoes or forwards the
salt or the instruction.

An account record held by the node (`PaymentAccount`) is a trust signal only; it is never the source of the committed
terms.

## 7. Storage

> Corrigido 2026-12-07: the statement below was wrong. The database CHECK on `commitment_pairs` required the V1 domain
> tag for every pair, so a valid V2 pair was refused. A new migration (`20261207120000_commitment_pairs_v2_tag`) replaces
> only that CHECK: V1 with the v1 tag, V2 with the v2 tag, anything else refused; the other bindings are unchanged, no
> earlier migration is edited and no row is rewritten. V1 stays readable and is never a fallback.

No database migration is needed. The pair already stores the canonical commitment object (`commitment_pairs.trade`,
JSON) and its digest (`commitmentDigest`); a V2 object fits there unchanged, its version is read from the object, and
the database rules that read the stored commitment read only individual V1 keys. If the implementation finds a reason to
add a column after all, the migration is written additively and is not applied without a separate decision.

## 8. Tests required of the implementation

- The golden vectors reproduced byte for byte, by the server and the SDK.
- V1 vectors frozen and unchanged; existing V1 pairs still valid.
- Domain separation both ways (the V2 field set under the V1 tag is not the V2 digest; a V1 commitment never verifies as
  V2).
- Injectivity: a changed salt, a changed field, and bytes moved across an element boundary all give different digests.
- Version selection: no version is V1, 2 is V2, anything else refused (including the string `"2"`); a V2 field present
  in a V1 object refused; a non-canonical salt or digest encoding refused.
- Arbitration binding: an arbitration commitment whose `commitmentDomainTag` does not match the referenced trade's tag
  is refused both ways (a V1 tag on a V2 trade, a V2 tag on a V1 trade).
- Version policy: a V1 proposal with a remote-destination method refused by the node and by the buyer's SDK (mutant:
  V1 accepted where V2 is required); a V1-only SDK refuses a V2 proposal as an unknown version.
- Buyer check: the instruction is shown only after it matches the signed digest (mutant: shown unchecked).
- Node handling: at confirmation and dispute the submitted salt and instruction are never persisted nor logged (checked
  with the same structural search).
- Salt exposure: a structural test that searches the vector's salt and instruction in log output, serialized errors,
  events and responses, with a mutant that logs the salt.
- Verification: wrong salt, altered instruction, another pair's digest, loss at one end (verifiable), loss at both
  ends (fail closed), tampering in transit; one mutant per check.

## 9. Open decisions

- Schemas for `CASH` and `OTHER` (refused in V2 until decided).
- The canonical address form for `CRYPTO_DIRECT` networks not covered in section 4 (refused until defined).
- The encrypted party-to-party channel used to hand over `(salt, instruction)`: this specification depends on it and
  does not define it. Until it is decided, the implementation is tested with a stub channel and the destination binding
  is not considered complete or activatable.
- A per-offer minimum commitment version (needs a change to the signed offer envelope).
