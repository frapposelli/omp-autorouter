import { test } from "bun:test";
import { cfgWith, defined, noLearning } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { corpusBacktest, offlineBacktest } from "../src/domain/backtest.ts";

// ── backtest ────────────────────────────────────────────────────────────────
test("offline backtest reports changes caused by learned bias", () => {
  const cfg = cfgWith({});
  const d = (id: string, choice: string, probs: Record<string, number>) => ({
    v: 1 as const,
    kind: "decision" as const,
    id,
    ts: 1,
    sessionId: "s",
    trigger: "t",
    promptHash: "h",
    evaluator: "omp" as const,
    evaluatorModel: null,
    classified: choice,
    confidence: defined(probs[choice], `a probability for ${choice}`),
    probabilities: probs,
    bias: {},
    gates: {},
    selectedTier: choice,
    action: "switch" as const,
    reason: "classified" as const,
    targetSpec: null,
    targetModelId: null,
    latencyMs: 1,
    contextTokens: 0,
    rubric: 1,
  });
  const ds = [
    d("a", "simple", { simple: 0.5, standard: 0.45, complex: 0.05 }),
    d("b", "complex", { simple: 0.05, standard: 0.05, complex: 0.9 }),
  ];
  const outs = [
    {
      v: 1 as const,
      kind: "outcome" as const,
      id: "a",
      ts: 2,
      tier: "simple",
      reward: -1,
      source: "explicit" as const,
    },
  ];
  const same = offlineBacktest(ds, outs, cfg, noLearning);
  assert.equal(same.agree, 2);
  const shifted = offlineBacktest(ds, outs, cfg, { bias: { simple: -0.5, standard: 0.25, complex: 0.25 }, gates: {} });
  assert.equal(shifted.changed.length, 1);
  assert.equal(shifted.changed[0]?.to, "standard");
  assert.equal(shifted.negativeChanged, 1);
});
test("corpus backtest builds a confusion matrix", async () => {
  const cfg = cfgWith({});
  const r = await corpusBacktest(
    [{ prompt: "typo", expected: "simple" }, { prompt: "race", expected: "complex" }, { prompt: "x" }],
    cfg,
    (s) =>
      Promise.resolve({
        source: "omp",
        choice: s.current_task === "race" ? "standard" : "simple",
        confidence: 0.9,
        probabilities: null,
        latencyMs: 5,
      }),
  );
  assert.equal(r.labeled, 2);
  assert.equal(r.unknownLabels, 0);
  assert.equal(r.agree, 1);
  assert.equal(r.confusion.get("complex")?.get("standard"), 1);
});
