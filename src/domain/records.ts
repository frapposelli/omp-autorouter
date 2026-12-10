// Reading the decision log and the backtest corpus back. Both are files, written by this version, an
// older one, a newer one or a person: every field is checked, and a record that does not fit is left
// out rather than half-trusted.

import { isOutcomeSource } from "./codes.ts";
import { isRecord } from "./textutil.ts";
import type { CorpusItem, LoggedDecision, OutcomeRecord } from "./types.ts";

type Raw = Record<string, unknown>;

const isString = (x: unknown): x is string => typeof x === "string";
const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isStringOrNull = (x: unknown): x is string | null => x === null || typeof x === "string";

/** `x` when it is a list of strings. */
function strings(x: unknown): string[] | undefined {
  return Array.isArray(x) && x.every(isString) ? x : undefined;
}

/** `x` when it is a table of finite numbers. */
function numberTable(x: unknown): Record<string, number> | undefined {
  if (!isRecord(x)) return undefined;
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(x)) {
    if (!isNumber(value)) return undefined;
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function parseDecision(r: Raw): LoggedDecision | undefined {
  const bias = numberTable(r.bias);
  const gates = numberTable(r.gates);
  const probabilities = r.probabilities === null ? null : numberTable(r.probabilities);
  // The first builds wrote neither of these two.
  const evaluatorModel = r.evaluatorModel ?? null;
  const contextTokens = r.contextTokens ?? 0;
  if (
    !isString(r.id) ||
    !r.id ||
    !isNumber(r.ts) ||
    !isString(r.sessionId) ||
    !isString(r.trigger) ||
    !isString(r.promptHash) ||
    (r.evaluator !== "omp" && r.evaluator !== "none") ||
    !isStringOrNull(evaluatorModel) ||
    !isStringOrNull(r.classified) ||
    !(r.confidence === null || isNumber(r.confidence)) ||
    probabilities === undefined ||
    !bias ||
    !gates ||
    !isStringOrNull(r.selectedTier) ||
    (r.action !== "switch" && r.action !== "keep") ||
    !isString(r.reason) ||
    !isStringOrNull(r.targetSpec) ||
    !isStringOrNull(r.targetModelId) ||
    !isNumber(r.latencyMs) ||
    !isNumber(contextTokens) ||
    !isNumber(r.rubric)
  )
    return undefined;
  return {
    v: 1,
    kind: "decision",
    id: r.id,
    ts: r.ts,
    sessionId: r.sessionId,
    trigger: r.trigger,
    promptHash: r.promptHash,
    excerpt: isString(r.excerpt) ? r.excerpt : undefined,
    evaluator: r.evaluator,
    evaluatorModel,
    classified: r.classified,
    confidence: r.confidence,
    probabilities,
    bias,
    gates,
    selectedTier: r.selectedTier,
    action: r.action,
    reason: r.reason,
    targetSpec: r.targetSpec,
    targetModelId: r.targetModelId,
    tried: strings(r.tried),
    thinking: isString(r.thinking) ? r.thinking : undefined,
    dryRun: r.dryRun === true ? true : undefined,
    wouldSwitch: typeof r.wouldSwitch === "boolean" ? r.wouldSwitch : undefined,
    circuit: strings(r.circuit),
    latencyMs: r.latencyMs,
    contextTokens,
    rubric: r.rubric,
  };
}

function parseOutcome(r: Raw): OutcomeRecord | undefined {
  if (!isString(r.id) || !isNumber(r.ts) || !isString(r.tier) || !isNumber(r.reward) || !isOutcomeSource(r.source))
    return undefined;
  return {
    v: 1,
    kind: "outcome",
    id: r.id,
    ts: r.ts,
    tier: r.tier,
    reward: r.reward,
    source: r.source,
    note: isString(r.note) ? r.note : undefined,
  };
}

/**
 * One line of the decision log, or undefined when it is not a version-1 decision or outcome with
 * every required field. Optional fields that do not fit are dropped, not fatal.
 */
export function parseLogRecord(raw: Raw): LoggedDecision | OutcomeRecord | undefined {
  if (raw.v !== 1) return undefined;
  if (raw.kind === "decision") return parseDecision(raw);
  if (raw.kind === "outcome") return parseOutcome(raw);
  return undefined;
}

/** One line of the backtest corpus: a prompt, and optionally the tier it should get. */
export function parseCorpusItem(raw: Raw): CorpusItem | undefined {
  if (!isString(raw.prompt) || !raw.prompt.trim()) return undefined;
  return { prompt: raw.prompt, expected: isString(raw.expected) ? raw.expected : undefined, tags: strings(raw.tags) };
}
