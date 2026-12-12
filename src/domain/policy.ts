// Tier selection: classifier output + learned per-tier bias/gates → routing decision.

import type { SelectionReason } from "./codes.ts";
import type { AutorouterConfig } from "./config.ts";
import type { Classification } from "./types.ts";

export interface TierParams {
  bias: Record<string, number>;
  gates: Record<string, number>;
}

export interface Selection {
  /** Tier to route to; null = keep current model. */
  tier: string | null;
  /** Tier the adjusted distribution prefers (before gating/exploration). */
  adjustedChoice: string;
  adjustedConfidence: number;
  gate: number;
  reason: SelectionReason;
}

/**
 * Some judges return only choice+confidence: spread the remainder uniformly so bias can act on it.
 * A full distribution is used as-is.
 */
function distribution(
  c: Pick<Classification, "choice" | "confidence" | "probabilities">,
  tiers: readonly string[],
): Record<string, number> {
  if (c.probabilities) return Object.fromEntries(tiers.map((t) => [t, c.probabilities?.[t] ?? 0]));
  const rest = tiers.length > 1 ? (1 - c.confidence) / (tiers.length - 1) : 0;
  return Object.fromEntries(tiers.map((t) => [t, t === c.choice ? c.confidence : rest]));
}

/** softmax(log p + bias): bias shifts odds multiplicatively by e^bias. */
function adjust(
  dist: Record<string, number>,
  bias: Record<string, number>,
  tiers: readonly string[],
): Map<string, number> {
  const logits = tiers.map((t): [string, number] => [t, Math.log(Math.max(dist[t] ?? 0, 1e-9)) + (bias[t] ?? 0)]);
  const m = Math.max(...logits.map(([, l]) => l));
  const ex = logits.map(([t, l]): [string, number] => [t, Math.exp(l - m)]);
  const z = ex.reduce((a, [, e]) => a + e, 0);
  return new Map(ex.map(([t, e]) => [t, e / z]));
}

/**
 * The tier to route to. Exploration (occasionally taking a neighbouring tier, `learning.exploreRate`)
 * needs randomness: it only happens when `rng` is given, so a replay or a test without one is deterministic.
 */
export function select(
  c: Pick<Classification, "choice" | "confidence" | "probabilities">,
  cfg: AutorouterConfig,
  params: TierParams,
  rng?: () => number,
): Selection {
  const tiers = cfg.tiers.map((t) => t.name);
  const useLearning = cfg.learning.enabled;
  const adj = adjust(distribution(c, tiers), useLearning ? params.bias : {}, tiers);
  const [head, ...others] = adj;
  if (!head)
    return {
      tier: null,
      adjustedChoice: c.choice,
      adjustedConfidence: 0,
      gate: cfg.routing.minConfidence,
      reason: "uncertain:keep",
    };
  // Ties resolve to the higher tier (array order = ascending capability), matching the rubric.
  let [best, conf] = head;
  for (const [t, p] of others) {
    if (p >= conf) {
      best = t;
      conf = p;
    }
  }
  // Classifier's own pick wins exact ties to keep zero-bias behavior identical to the raw answer.
  const chosen = adj.get(c.choice);
  if (chosen !== undefined && chosen >= conf - 1e-12) {
    best = c.choice;
    conf = chosen;
  }
  const gate = Math.max(cfg.routing.minConfidence, useLearning ? (params.gates[best] ?? 0) : 0);

  if (conf < gate) {
    const r = cfg.routing.onUncertain;
    if (r === "default")
      return {
        tier: cfg.routing.defaultTier,
        adjustedChoice: best,
        adjustedConfidence: conf,
        gate,
        reason: "uncertain:default",
      };
    if (r === "escalate") {
      const up = tiers[tiers.indexOf(best) + 1] ?? best;
      return { tier: up, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "uncertain:escalate" };
    }
    return { tier: null, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "uncertain:keep" };
  }

  if (rng && useLearning && cfg.learning.exploreRate > 0 && rng() < cfg.learning.exploreRate) {
    const i = tiers.indexOf(best);
    const neighbors = [tiers[i - 1], tiers[i + 1]].filter((t): t is string => t !== undefined);
    if (neighbors.length) {
      const pick = neighbors[Math.floor(rng() * neighbors.length) % neighbors.length] ?? best;
      return { tier: pick, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "explore" };
    }
  }
  return { tier: best, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "classified" };
}
