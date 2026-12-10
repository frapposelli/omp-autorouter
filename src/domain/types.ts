// Shared wire/storage types for the omp-autorouter extension.

import type { DecisionReason, OutcomeSource } from "./codes.ts";

/** The fields of omp's `Model` the router reads; values passed back to the host are host objects. */
export interface ModelRef {
  provider: string;
  id: string;
}

/** Reasoning efforts a model can be asked for, least to most intensive. */
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/**
 * Every value a tier's `thinking` can take: "default" leaves the session's level alone, "off" disables
 * reasoning, "auto" lets omp choose. The single list: validation, the editor and effort clamping derive from it.
 */
export const THINKING_LEVELS = ["default", "off", ...EFFORTS, "auto"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isEffort(v: unknown): v is Effort {
  return EFFORTS.some((e) => e === v);
}

export function isThinkingLevel(v: unknown): v is ThinkingLevel {
  return THINKING_LEVELS.some((l) => l === v);
}

export interface RecentMessage {
  role: string;
  content: string;
}

/** The `state` object sent to /v1/systemone (System One contract). */
export interface SystemOneState {
  system: string;
  original_task: string;
  current_task: string;
  recent_messages: RecentMessage[];
  message_count: number;
  tool_count: number;
  context_is_excerpt: boolean;
}

interface QuestionChoice {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export type Questions = Record<string, QuestionChoice>;

export interface Classification {
  /** Who classified: always omp's judge. Kept because decision logs record it. */
  source: "omp";
  choice: string;
  confidence: number;
  /** The judge's full distribution when it returned one that sums to 1; null for choice+confidence only. */
  probabilities: Record<string, number> | null;
  latencyMs: number;
  cached?: boolean;
  /** Model that answered, when the judge reports it. */
  model?: string;
}

export interface DecisionRecord {
  v: 1;
  kind: "decision";
  id: string;
  ts: number;
  sessionId: string;
  trigger: string;
  promptHash: string;
  excerpt?: string;
  /** "omp" when a judge answered, "none" when it could not. */
  evaluator: "omp" | "none";
  /** Judge model that answered, e.g. "jev-1.14.0". */
  evaluatorModel: string | null;
  classified: string | null;
  confidence: number | null;
  probabilities: Record<string, number> | null;
  bias: Record<string, number>;
  gates: Record<string, number>;
  selectedTier: string | null;
  action: "switch" | "keep";
  reason: DecisionReason;
  targetSpec: string | null;
  targetModelId: string | null;
  /** The tier's candidates in order, each as `formatCandidate` writes it ("@slow (circuit open)"). */
  tried?: string[];
  /** Thinking level applied (or that a dry run would apply). */
  thinking?: string;
  /** Dry run: classified and logged, but nothing was switched. */
  dryRun?: boolean;
  /** Dry run: the switch that would have happened (model or thinking differs from the session's). */
  wouldSwitch?: boolean;
  /** Models whose circuit was open when this decision was made. */
  circuit?: string[];
  latencyMs: number;
  /** Context size (tokens, incl. prompt estimate) the switch-fit check used. */
  contextTokens: number;
  rubric: number;
}

/** A decision as read back from the log: its reason may be one another version wrote (see parseReason). */
export type LoggedDecision = Omit<DecisionRecord, "reason"> & { reason: string };

export interface OutcomeRecord {
  v: 1;
  kind: "outcome";
  id: string;
  ts: number;
  tier: string;
  reward: number;
  source: OutcomeSource;
  note?: string;
}

/**
 * What JSON.stringify writes faithfully. A Map, a Set or a class instance is not one (it is written as
 * `{}`): serialise it first.
 */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface CorpusItem {
  prompt: string;
  expected?: string;
  tags?: string[];
}
