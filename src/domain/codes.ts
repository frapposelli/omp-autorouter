// The codes the decision log stores as strings: why a decision ended as it did, what became of each
// candidate model, and where an outcome came from. This is the only place that builds or reads them.

export const REASON_CODES = [
  "classified",
  "explore",
  "uncertain:default",
  "uncertain:keep",
  "uncertain:escalate",
  "escalate",
  "unavailable",
  "unresolved",
  "setModel_refused",
  "setModel_failed",
] as const;
type ReasonCode = (typeof REASON_CODES)[number];

/** Codes the log follows with `:` and a detail (the classifier's error code, the candidates, the error). */
const DETAILED_CODES = ["escalate", "unavailable", "unresolved", "setModel_failed"] as const;
type DetailedCode = (typeof DETAILED_CODES)[number];

/** A decision's `reason` as logged: a code, or a detailed code and its detail. */
export type DecisionReason = Exclude<ReasonCode, DetailedCode> | `${DetailedCode}:${string}`;

/** What the policy itself can answer (the rest happen while classifying or switching). */
export type SelectionReason = Extract<DecisionReason, "classified" | "explore" | `uncertain:${string}`>;

/** How a decision ended: a tier was chosen, the classifier was unsure, or something did not work. */
type ReasonKind = "routed" | "uncertain" | "failed";

function reasonKind(code: ReasonCode): ReasonKind {
  switch (code) {
    case "classified":
    case "explore":
    case "escalate":
      return "routed";
    case "uncertain:default":
    case "uncertain:keep":
    case "uncertain:escalate":
      return "uncertain";
    case "unavailable":
    case "unresolved":
    case "setModel_refused":
    case "setModel_failed":
      return "failed";
  }
}

export interface ParsedReason {
  /** "unknown": written by a version with a code this one does not have; `detail` is then the whole text. */
  code: ReasonCode | "unknown";
  detail: string;
  kind: ReasonKind;
}

/** Reads a logged reason. Takes any string because the log is a file. */
export function parseReason(reason: string): ParsedReason {
  const exact = REASON_CODES.find((c) => c === reason);
  if (exact) return { code: exact, detail: "", kind: reasonKind(exact) };
  const cut = reason.indexOf(":");
  const code = DETAILED_CODES.find((c) => c === reason.slice(0, cut));
  if (code) return { code, detail: reason.slice(cut + 1), kind: reasonKind(code) };
  return { code: "unknown", detail: reason, kind: "routed" };
}

/** Why a tier's candidate model was passed over. */
const REJECTIONS = ["no fit", "unavailable", "circuit open", "no image input", "context"] as const;
type Rejection = (typeof REJECTIONS)[number];

/** One of a tier's candidates (a spec, a role alias, "auto") and, when it was passed over, why. */
export interface Candidate {
  spec: string;
  rejected?: Rejection;
}

/** A candidate as logged: `spec`, or `spec (why)`. */
export function formatCandidate(c: Candidate): string {
  return c.rejected ? `${c.spec} (${c.rejected})` : c.spec;
}

/** Reads a logged candidate. Only a known rejection counts as one, so a spec may itself end in brackets. */
export function parseCandidate(logged: string): Candidate {
  const rejected = REJECTIONS.find((r) => logged.endsWith(` (${r})`));
  return rejected ? { spec: logged.slice(0, -` (${rejected})`.length), rejected } : { spec: logged };
}

/**
 * Where an outcome's reward came from:
 * - explicit: `/router good|bad`.
 * - override: the user switched models by hand after a routed turn.
 * - turn_ok: the turn ended cleanly.
 * - auto_retry: the provider retried.
 * - judge_*: the judge scored the finished turn.
 * - verify_*: the configured checks (tests, lint, build) passed or failed when the agent was about to stop.
 */
const OUTCOME_SOURCES = [
  "explicit",
  "override",
  "turn_ok",
  "auto_retry",
  "judge_ok",
  "judge_insufficient",
  "judge_overkill",
  "verify_pass",
  "verify_fail",
] as const;
export type OutcomeSource = (typeof OUTCOME_SOURCES)[number];

export function isOutcomeSource(x: unknown): x is OutcomeSource {
  return OUTCOME_SOURCES.some((s) => s === x);
}
