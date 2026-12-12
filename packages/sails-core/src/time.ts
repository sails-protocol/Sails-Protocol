/**
 * Explicit time input.
 *
 * `docs/CORE_ARCHITECTURE.md` §14 and
 * `docs/CORE_IMPLEMENTATION_ARCHITECTURE.md` §24: time may be an
 * explicit, committed semantic evaluation input — never something Pure
 * Core reads for itself, and never automatically an Assertion (there is
 * no fallible claim being made when a leaf predicate compares an
 * already-recorded timestamp against an explicitly supplied evaluation
 * time).
 *
 * `EvaluationTime` is a plain integer (milliseconds since the Unix
 * epoch) rather than a JS `Date` — a `Date` object is a TypeScript/JS
 * runtime value with mutation methods and environment-dependent
 * formatting; an integer millisecond count is the same concept a Rust
 * or Go implementation represents identically, with nothing
 * language-specific leaking into what the number itself means.
 */
import { Brand } from './identifiers'

export type EvaluationTime = Brand<number, 'EvaluationTime'>

// A safe integer, per the semantic profile's integer time rule: a fraction is refused, never rounded, and beyond
// Number.MAX_SAFE_INTEGER two different instants can compare equal. Negative values (before 1970) stay valid.
export function createEvaluationTime(millisecondsSinceEpoch: number): EvaluationTime {
  if (!Number.isSafeInteger(millisecondsSinceEpoch)) {
    throw new Error(`EvaluationTime must be a safe integer number of milliseconds since the Unix epoch, got ${millisecondsSinceEpoch}`)
  }
  return millisecondsSinceEpoch as EvaluationTime
}

export function isAtOrAfter(time: EvaluationTime, deadline: EvaluationTime): boolean {
  return (time as number) >= (deadline as number)
}
