# conformance/

Public, language-neutral semantic material for Sails Core — the answer
to "how can an implementation claim it evaluates the same Sails
semantics as another, without saying 'because both use this TypeScript
package'?" See `docs/CORE_IMPLEMENTATION_ARCHITECTURE.md` sections
5-7 and 19 before changing anything here.

**None of this is normative on its own.** It exists to make the
already-frozen `docs/SEMANTIC_KERNEL.md` and `docs/CORE_ARCHITECTURE.md`
independently implementable — it never redefines them, and if anything
here appears to conflict with either, they govern and this is wrong.

## Layout

```
conformance/
  profiles/    Canonical Semantic Profile definitions
  evaluators/  Canonical Evaluator Identity semantic definitions
  rulesets/    Versioned Ruleset definitions and references
  vectors/     Evaluator conformance vectors and separate trade-commitment vectors
```

This repository uses stable, repository-relative paths for definition
and vector-file references rather than private URLs, local absolute
paths, line-number identifiers, or invented registry URLs. This is a
repository convention supporting the publicly identifiable behavioral
definition required by `docs/CORE_IMPLEMENTATION_ARCHITECTURE.md` §5;
it is not a universal path-format requirement.

## What a Canonical Evaluator Identity actually is

None of these alone define semantic identity, and none is compared
anywhere in this directory's own JSON: npm package name, npm package
version, a Git commit, a binary or source-code hash, a TypeScript
class/function name, a module path, a container image, a deployment ID.
A **Canonical Evaluator Identity** (`{ name, version }`) is a label that
*resolves to* one JSON file under `evaluators/` — that file, not any
TypeScript source, is the semantic definition. `packages/sails-core/src/evaluators/`
contains a **Reference TypeScript Evaluator** — one conformant
*implementation* of that definition, in this language, in this
repository. An independent Rust or Go implementation may target the same
identity using the public definition and vectors; declaring that identity
or building from those artifacts does not establish conformance. A claim
of matching behavior requires evidence from the specific implementation
under evaluation, limited to the exercised inputs.

## Evaluator definition shape (`evaluators/*.json`)

`evaluatorIdentity`, `semanticProfileIdentity`, `inputs` (name + type +
description, per input — the evaluator's full input contract),
`output` (the evaluator's result type, either `ConditionResult` or
`CorrespondenceResult`, with its reachable values and rationale), `rule` (the exact deterministic behavior, in prose
precise enough to implement from), `determinism` (a purity/no-hidden-input
statement), `normativeReferences` (pointers into the already-frozen
documents — never duplicated here), `conformanceVectors` (a
repository-relative path).

## Profile shape (`profiles/*.json`)

Only the cross-language ambiguity classes the *current* evaluators
actually depend on — integer representation and comparison, the
canonical `ConditionResult` string values, and which vector fields are
semantically binding versus documentation-only. A profile version's
`notSpecifiedByThisVersion` field lists what is deliberately still
open, so absence reads as a disclosed scope boundary, never a silent
gap. The published profile describes a limited set of ambiguity classes;
this inventory does not establish a complete canonical encoding surface.
See `docs/CORE_ARCHITECTURE.md` §18 for the architectural requirement.

## Evaluator vector shape (`vectors/*.vectors.json`)

A JSON array of `{ vectorId, evaluatorIdentity, profileIdentity, semanticDefinitionReference, input, expectedOutput }`.
**Only `input` and `expectedOutput` are semantically binding** — the
other four fields are documentation/bookkeeping only, never compared
during conformance checking (this is what makes an identity-spoofing
test meaningful: a vector can carry whatever labels a test wants while
the actual check still runs correctly). Every value is plain JSON —
no `undefined`, `BigInt`, `Date`, functions, class instances, `Map`,
`Set`, `NaN`, or `Infinity` — a constraint the JSON format itself
enforces, not merely a style guide.

The trade-commitment V1 and V2 vector files use separate, version-specific
object layouts for commitment tests, not this evaluator-vector array
contract. Do not apply the evaluator-vector schema to those files.

## Recognized ≠ conformant

"Recognized" means a semantic definition file exists and resolves for
a claimed identity — necessarily a tooling-level fact, since it
requires reading a file; Pure Core itself never gains an "is this
recognized" concept. "Conformant" means a *specific supplied
implementation*, when actually run against the vectors, produces
matching output — determined only by running it, never by whether it
merely *declares* the right identity. `scripts/run-conformance-harness.ts`
keeps these two facts separate in its own report; neither implies the
other, and no boolean anywhere in this repository claims an
implementation is "certified."

## Running it

```bash
npm run check:conformance
```

Loads every registered evaluator, checks it against its real vectors,
and exits non-zero if anything fails or is unrecognized. This script
lives outside Pure Core's own boundary (`packages/sails-core/src/`) —
it does real file I/O, which the M0 boundary checker correctly forbids
inside Core itself. The pure comparison logic it calls
(`runConformanceVectors`, `packages/sails-core/src/conformance.ts`) does
live inside Core, since comparing an already-computed actual value
against an already-supplied expected one is ordinary pure computation.

## What conformance vectors are, and are not

Conformance vectors are **evidence of behavioral conformance** for the
specific inputs they cover — never **formal proof of semantic
equivalence** across all possible inputs. Passing every vector here
does not prove an implementation is correct for untested inputs; it
proves it agrees with the reference on the inputs someone thought to
write down. This is a permanent, honest limit of testing-based
conformance, not a defect this directory tries to paper over — see
`docs/CORE_IMPLEMENTATION_ARCHITECTURE.md` §6.

## Status

The repository contains four evaluator definitions (timelock, attribution,
condition algebra and destination correspondence), one semantic profile
(`sails-semantic-profile@1.0`), one escrow-timelock-expiry Ruleset definition,
and separate V1/V2 trade-commitment vector files. The evaluator harness
registers the four evaluator identities; this inventory does not assert a
fresh successful run or a complete semantic surface. Ruleset admission
tooling (deciding whether a Ruleset/Evaluator/Profile combination is
*trusted*, as opposed to merely *resolvable*) and a general external
publication process for evaluator identities remain open — see
Technical Debt item 38.
