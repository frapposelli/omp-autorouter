// Online learning of per-tier bias (shifts the classifier's odds) and confidence gates.
// Explainable by design: every parameter is a number per tier, every update is a logged reward.

import type { OutcomeSource } from "./codes.ts";
import type { AutorouterConfig } from "./config.ts";
import { clamp } from "./numbers.ts";
import type { TierParams } from "./policy.ts";
import { isRecord } from "./textutil.ts";
import type { Json, OutcomeRecord } from "./types.ts";

export interface TierStats {
  bias: number;
  gate: number;
  /** Outcomes observed for decisions that routed to this tier. */
  n: number;
  rewardSum: number;
  positive: number;
  negative: number;
}

export interface LearningState {
  /** By tier name. A Map, because the names come from files: any name is only ever a key. */
  tiers: Map<string, TierStats>;
  updatedAt: number;
}

export function emptyLearning(): LearningState {
  return { tiers: new Map(), updatedAt: 0 };
}

/** Accept only well-formed persisted state (`serializeLearning` wrote it); anything else starts fresh. */
export function parseLearning(raw: unknown): LearningState {
  const s = emptyLearning();
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.tiers)) return s;
  for (const [name, t] of Object.entries(raw.tiers)) {
    if (!isRecord(t)) continue;
    s.tiers.set(name, {
      bias: finite(t.bias),
      gate: finite(t.gate),
      n: finite(t.n),
      rewardSum: finite(t.rewardSum),
      positive: finite(t.positive),
      negative: finite(t.negative),
    });
  }
  s.updatedAt = finite(raw.updatedAt);
  return s;
}

/** The learned state as `learning.json` holds it. */
export function serializeLearning(s: LearningState): Json {
  return {
    v: 1,
    tiers: Object.fromEntries([...s.tiers].map(([name, t]) => [name, { ...t }])),
    updatedAt: s.updatedAt,
  };
}

function finite(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function stats(s: LearningState, tier: string): TierStats {
  let t = s.tiers.get(tier);
  if (!t) {
    t = { bias: 0, gate: 0, n: 0, rewardSum: 0, positive: 0, negative: 0 };
    s.tiers.set(tier, t);
  }
  return t;
}

/**
 * Apply one outcome (a reward of −1…+1 for the tier a decision routed to).
 * - Statistics always accumulate; a reward that is not a finite number is ignored outright.
 * - Once the tier has `minSamples` outcomes: quality signals move bias by lr·reward and raise the gate
 *   on negatives (gateLr·|r|) / lower it on positives (gateLr·r/2); a clean turn only lowers the gate
 *   (gateLr·r/2); a provider retry moves nothing.
 * - Biases are re-centered (mean 0 across configured tiers) so global drift cannot change argmax.
 */
export function applyReward(
  s: LearningState,
  cfg: AutorouterConfig,
  { tier, reward, source, ts }: Pick<OutcomeRecord, "tier" | "reward" | "source" | "ts">,
): void {
  const names = cfg.tiers.map((t) => t.name);
  if (!names.includes(tier) || !Number.isFinite(reward)) return;
  const r = clamp(reward, -1, 1);
  const t = stats(s, tier);
  t.n++;
  t.rewardSum += r;
  if (r > 0) t.positive++;
  else if (r < 0) t.negative++;
  s.updatedAt = ts;
  if (t.n < cfg.learning.minSamples) return;

  const L = cfg.learning;
  switch (source) {
    case "auto_retry":
      // Statistics only. A provider retry says the provider hiccuped, not that the tier was wrong (the
      // circuit breaker deals with a failing model); as a penalty it would arrive on a fixed share of
      // the busiest tier's turns and push that tier's bias and gate one way.
      return;
    case "turn_ok":
      // A clean turn never moves bias: it says nothing about whether another tier would have done
      // better, and it arrives on every turn of the most-used tier, so it would ratchet routing toward
      // whatever is routed most. It does let a raised gate decay, which is the counterweight to the
      // penalties (overrides, `/router bad`) that raise gates: without it a gate could only ever go up
      // unless the user remembered to run `/router good`.
      if (r > 0) t.gate = clamp(t.gate - (L.gateLr * r) / 2, 0, L.maxGate);
      return;
    case "judge_ok":
    case "judge_insufficient":
    case "judge_overkill":
    case "verify_pass":
    case "verify_fail":
      applyVerdict(s, cfg, { tier, verdict: source, weight: Math.abs(r) });
      return;
    case "explicit":
    case "override": {
      t.bias = clamp(t.bias + L.lr * r, -L.maxBias, L.maxBias);
      t.gate = clamp(r < 0 ? t.gate + L.gateLr * -r : t.gate - (L.gateLr * r) / 2, 0, L.maxGate);
      const mean = names.reduce((a, n) => a + stats(s, n).bias, 0) / names.length;
      for (const n of names) stats(s, n).bias = clamp(stats(s, n).bias - mean, -L.maxBias, L.maxBias);
    }
  }
}

/**
 * Judge verdicts and verification results carry a direction, so they move bias between neighbouring tiers instead of
 * through a symmetric reward:
 * - insufficient: routed tier down, the tier above up (it should have gone higher).
 * - overkill: routed tier down, the tier below up.
 * - ok: lowers the routed tier's gate only. No bias, so a busy tier cannot ratchet from clean turns.
 * A verification result is objective but works the same way: failing checks say the tier was not
 * enough for the work (insufficient), passing checks say it was (ok).
 * Verdicts never raise a gate (only explicit and override negatives do), so judge noise cannot
 * push gates toward maxGate.
 */
function applyVerdict(
  s: LearningState,
  cfg: AutorouterConfig,
  {
    tier,
    verdict,
    weight,
  }: { tier: string; verdict: Extract<OutcomeSource, `judge_${string}` | `verify_${string}`>; weight: number },
): void {
  const L = cfg.learning;
  const names = cfg.tiers.map((t) => t.name);
  const t = stats(s, tier);
  if (verdict === "judge_ok" || verdict === "verify_pass") {
    t.gate = clamp(t.gate - (L.gateLr * weight) / 2, 0, L.maxGate);
    return;
  }
  const i = names.indexOf(tier);
  const neighbour = verdict === "judge_insufficient" || verdict === "verify_fail" ? names[i + 1] : names[i - 1];
  if (!neighbour) return;
  const step = L.lr * weight;
  t.bias = clamp(t.bias - step, -L.maxBias, L.maxBias);
  const n = stats(s, neighbour);
  n.bias = clamp(n.bias + step, -L.maxBias, L.maxBias);
}

export function tierParams(s: LearningState, cfg: AutorouterConfig): TierParams {
  const bias: Record<string, number> = {};
  const gates: Record<string, number> = {};
  for (const { name } of cfg.tiers) {
    const t = s.tiers.get(name);
    bias[name] = t?.bias ?? 0;
    gates[name] = t?.gate ?? 0;
  }
  return { bias, gates };
}

/** Deterministically rebuild learning state from the outcome log (oldest first). */
export function replayOutcomes(outcomes: readonly OutcomeRecord[], cfg: AutorouterConfig): LearningState {
  const s = emptyLearning();
  for (const o of outcomes) applyReward(s, cfg, o);
  return s;
}
