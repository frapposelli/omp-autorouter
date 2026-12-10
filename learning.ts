// Online learning of per-tier bias (shifts the classifier's odds) and confidence gates.
// Explainable by design: every parameter is a number per tier, every update is a logged reward.
// Pure module.

import type { AutorouterConfig } from "./config.ts";
import { isReservedName } from "./config.ts";
import type { TierParams } from "./policy.ts";
import { isRecord } from "./textutil.ts";
import type { OutcomeRecord } from "./types.ts";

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
  v: 1;
  tiers: Record<string, TierStats>;
  updatedAt: number;
}

export function emptyLearning(): LearningState {
  return { v: 1, tiers: {}, updatedAt: 0 };
}

/** Accept only well-formed persisted state; anything else starts fresh. */
export function parseLearning(raw: unknown): LearningState {
  const s = emptyLearning();
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.tiers)) return s;
  for (const [name, t] of Object.entries(raw.tiers)) {
    if (!isRecord(t) || isReservedName(name)) continue;
    s.tiers[name] = {
      bias: finite(t.bias),
      gate: finite(t.gate),
      n: finite(t.n),
      rewardSum: finite(t.rewardSum),
      positive: finite(t.positive),
      negative: finite(t.negative),
    };
  }
  s.updatedAt = finite(raw.updatedAt);
  return s;
}

function finite(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function stats(s: LearningState, tier: string): TierStats {
  // Own entries only: `s.tiers.constructor` would otherwise find Object's and "update" a built-in.
  if (!Object.hasOwn(s.tiers, tier)) s.tiers[tier] = { bias: 0, gate: 0, n: 0, rewardSum: 0, positive: 0, negative: 0 };
  return s.tiers[tier];
}

/**
 * Outcome sources that only accumulate statistics. A provider retry says the provider hiccuped, not
 * that the tier was wrong (the circuit breaker deals with a failing model); as a penalty it would
 * arrive on a fixed share of the busiest tier's turns and push that tier's bias and gate one way.
 */
export const STATS_ONLY_SOURCES: Record<string, true> = { auto_retry: true };

/**
 * A clean turn. It never moves bias: it says nothing about whether another tier would have done
 * better, and it arrives on every turn of the most-used tier, so it would ratchet routing toward
 * whatever is routed most. It does let a raised gate decay, which is the counterweight to the
 * penalties (overrides, `/router bad`) that raise gates: without it a gate could only ever go up
 * unless the user remembered to run `/router good`.
 */
export const CLEAN_TURN_SOURCE = "turn_ok";

/** Outcome sources from `verify` and the verdict each one maps to (see applyVerdict). */
export const VERIFY_VERDICTS: Record<string, "insufficient" | "ok"> = { verify_fail: "insufficient", verify_pass: "ok" };

/**
 * Apply one reward (−1…+1) to the tier a decision routed to.
 * - Statistics always accumulate; a reward that is not a finite number is ignored outright.
 * - Once the tier has `minSamples` outcomes: quality signals move bias by lr·reward and raise the gate
 *   on negatives (gateLr·|r|) / lower it on positives (gateLr·r/2); a clean turn only lowers the gate
 *   (gateLr·r/2); STATS_ONLY_SOURCES move nothing.
 * - Biases are re-centered (mean 0 across configured tiers) so global drift cannot change argmax.
 */
export function applyReward(
  s: LearningState,
  cfg: AutorouterConfig,
  tier: string,
  reward: number,
  source: string,
  ts = Date.now(),
): void {
  const names = cfg.tiers.map((t) => t.name).filter((n) => !isReservedName(n));
  if (!names.includes(tier) || !Number.isFinite(reward)) return;
  const r = Math.max(-1, Math.min(1, reward));
  const t = stats(s, tier);
  t.n++;
  t.rewardSum += r;
  if (r > 0) t.positive++;
  else if (r < 0) t.negative++;
  s.updatedAt = ts;
  if (Object.hasOwn(STATS_ONLY_SOURCES, source) || t.n < cfg.learning.minSamples) return;

  const L = cfg.learning;
  if (source === CLEAN_TURN_SOURCE) {
    if (r > 0) t.gate = clamp(t.gate - (L.gateLr * r) / 2, 0, L.maxGate);
    return;
  }
  if (source.startsWith("judge_")) {
    applyVerdict(s, cfg, tier, source.slice(6), Math.abs(r));
    return;
  }
  // Verification is directional like a judge verdict, but objective: failing checks say the tier
  // was not enough for the work, passing checks say it was (gate decay only, so the busiest tier
  // cannot ratchet from passes).
  if (Object.hasOwn(VERIFY_VERDICTS, source)) {
    applyVerdict(s, cfg, tier, VERIFY_VERDICTS[source], Math.abs(r));
    return;
  }
  t.bias = clamp(t.bias + L.lr * r, -L.maxBias, L.maxBias);
  t.gate = clamp(r < 0 ? t.gate + L.gateLr * -r : t.gate - (L.gateLr * r) / 2, 0, L.maxGate);

  const mean = names.reduce((a, n) => a + stats(s, n).bias, 0) / names.length;
  for (const n of names) s.tiers[n].bias = clamp(s.tiers[n].bias - mean, -L.maxBias, L.maxBias);
}

/**
 * Judge verdicts carry a direction, so they move bias between neighbouring tiers instead of
 * through a symmetric reward:
 * - insufficient: routed tier down, the tier above up (it should have gone higher).
 * - overkill: routed tier down, the tier below up.
 * - ok: lowers the routed tier's gate only. No bias, so a busy tier cannot ratchet from clean turns.
 * Verdicts never raise a gate (only explicit and override negatives do), so judge noise cannot
 * push gates toward maxGate.
 */
function applyVerdict(s: LearningState, cfg: AutorouterConfig, tier: string, verdict: string, weight: number): void {
  const L = cfg.learning;
  const names = cfg.tiers.map((t) => t.name);
  const t = stats(s, tier);
  if (verdict === "ok") {
    t.gate = clamp(t.gate - (L.gateLr * weight) / 2, 0, L.maxGate);
    return;
  }
  const i = names.indexOf(tier);
  const neighbour = verdict === "insufficient" ? names[i + 1] : verdict === "overkill" ? names[i - 1] : undefined;
  if (!neighbour) return;
  const step = L.lr * weight;
  t.bias = clamp(t.bias - step, -L.maxBias, L.maxBias);
  const n = stats(s, neighbour);
  n.bias = clamp(n.bias + step, -L.maxBias, L.maxBias);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function tierParams(s: LearningState, cfg: AutorouterConfig): TierParams {
  const bias: Record<string, number> = {};
  const gates: Record<string, number> = {};
  for (const { name } of cfg.tiers) {
    const t = Object.hasOwn(s.tiers, name) ? s.tiers[name] : undefined;
    bias[name] = t?.bias ?? 0;
    gates[name] = t?.gate ?? 0;
  }
  return { bias, gates };
}

/** Deterministically rebuild learning state from the outcome log (oldest first). */
export function replayOutcomes(outcomes: readonly OutcomeRecord[], cfg: AutorouterConfig): LearningState {
  const s = emptyLearning();
  for (const o of outcomes) applyReward(s, cfg, o.tier, o.reward, o.source, o.ts);
  return s;
}

export function formatLearning(s: LearningState, cfg: AutorouterConfig): string {
  const rows = cfg.tiers.map(({ name }) => {
    const t = s.tiers[name];
    if (!t) return `  ${name.padEnd(12)} bias +0.000  gate 0.000  n=0`;
    const sign = t.bias >= 0 ? "+" : "";
    const avg = t.n ? (t.rewardSum / t.n).toFixed(2) : "–";
    return `  ${name.padEnd(12)} bias ${sign}${t.bias.toFixed(3)}  gate ${t.gate.toFixed(3)}  n=${t.n} (+${t.positive}/−${t.negative}, avg ${avg})`;
  });
  const status = cfg.learning.enabled ? `on (minSamples ${cfg.learning.minSamples}, lr ${cfg.learning.lr})` : "off";
  return [`learning: ${status}`, ...rows].join("\n");
}
