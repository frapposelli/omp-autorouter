// Tier selection: classifier output + learned per-tier bias/gates → routing decision.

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
  reason: "classified" | "uncertain:keep" | "uncertain:default" | "uncertain:escalate" | "explore";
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
): Record<string, number> {
  const logits = tiers.map((t) => Math.log(Math.max(dist[t] ?? 0, 1e-9)) + (bias[t] ?? 0));
  const m = Math.max(...logits);
  const ex = logits.map((l) => Math.exp(l - m));
  const z = ex.reduce((a, b) => a + b, 0);
  return Object.fromEntries(tiers.map((t, i) => [t, ex[i] / z]));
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
  // Ties resolve to the higher tier (array order = ascending capability), matching the rubric.
  let best = tiers[0];
  for (const t of tiers) if (adj[t] >= adj[best]) best = t;
  // Classifier's own pick wins exact ties to keep zero-bias behavior identical to the raw answer.
  if (adj[c.choice] !== undefined && adj[c.choice] >= adj[best] - 1e-12) best = c.choice;
  const conf = adj[best];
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
      const up = tiers[Math.min(tiers.length - 1, tiers.indexOf(best) + 1)];
      return { tier: up, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "uncertain:escalate" };
    }
    return { tier: null, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "uncertain:keep" };
  }

  if (rng && useLearning && cfg.learning.exploreRate > 0 && rng() < cfg.learning.exploreRate) {
    const i = tiers.indexOf(best);
    const neighbors = [tiers[i - 1], tiers[i + 1]].filter((t): t is string => t !== undefined);
    if (neighbors.length) {
      const pick = neighbors[Math.floor(rng() * neighbors.length) % neighbors.length];
      return { tier: pick, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "explore" };
    }
  }
  return { tier: best, adjustedChoice: best, adjustedConfidence: conf, gate, reason: "classified" };
}
