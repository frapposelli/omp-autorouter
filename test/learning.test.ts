import { test } from "bun:test";
import { TIERS, cfgWith, defined, noLearning, viaJson } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { corpusBacktest, liveBacktest, offlineBacktest } from "../src/domain/backtest.ts";
import { isReservedName, tierNameError, validateConfig, warningText } from "../src/domain/config.ts";
import type { OutcomeSource } from "../src/domain/codes.ts";
import {
  applyReward,
  emptyLearning,
  parseLearning,
  replayOutcomes,
  serializeLearning,
  tierParams,
} from "../src/domain/learning.ts";
import { select } from "../src/domain/policy.ts";
import { parseLogRecord } from "../src/domain/records.ts";

test("zero bias reproduces the classifier choice", () => {
  const cfg = cfgWith({});
  for (const choice of TIERS) {
    const probs = Object.fromEntries(TIERS.map((t) => [t, t === choice ? 0.8 : 0.1]));
    assert.equal(select({ choice, confidence: 0.8, probabilities: probs }, cfg, noLearning).tier, choice);
  }
});
test("gate below confidence → keep / default / escalate", () => {
  const c = { choice: "simple", confidence: 0.4, probabilities: { simple: 0.4, standard: 0.35, complex: 0.25 } };
  assert.equal(select(c, cfgWith({ routing: { minConfidence: 0.5, onUncertain: "keep" } }), noLearning).tier, null);
  assert.equal(
    select(c, cfgWith({ routing: { minConfidence: 0.5 } }), noLearning).tier,
    "standard",
    "default policy: middle tier, not whatever was set last",
  );
  assert.equal(
    select(c, cfgWith({ routing: { minConfidence: 0.5, onUncertain: "default" } }), noLearning).tier,
    "standard",
  );
  assert.equal(
    select(c, cfgWith({ routing: { minConfidence: 0.5, onUncertain: "escalate" } }), noLearning).tier,
    "standard",
  );
});
test("learning: no update before minSamples, then bias shifts and re-centers", () => {
  const cfg = cfgWith({ learning: { minSamples: 3, lr: 0.5 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  assert.equal(defined(s.tiers.get("simple"), "the simple tier's state").bias, 0);
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  const p = tierParams(s, cfg);
  assert.ok(defined(p.bias.simple, "simple's bias") < 0);
  assert.ok(Math.abs(TIERS.reduce((a, t) => a + defined(p.bias[t], `${t}'s bias`), 0)) < 1e-9, "biases re-centered");
  assert.ok(defined(p.gates.simple, "simple's gate") > 0);
  // Borderline simple/standard now resolves upward.
  const c = { choice: "simple", confidence: 0.5, probabilities: { simple: 0.5, standard: 0.45, complex: 0.05 } };
  assert.equal(select(c, cfg, p, () => 1).tier, "standard");
  applyReward(s, cfg, { tier: "nonexistent", reward: -1, source: "explicit", ts: 0 });
  assert.equal(s.tiers.get("nonexistent"), undefined);
});
test("replaying the outcome log reproduces what online learning computed, for every kind of signal", () => {
  const cfg = cfgWith({ learning: { minSamples: 2, lr: 0.2, gateLr: 0.1 } });
  const signals: Array<[string, OutcomeSource, number]> = [
    ["complex", "explicit", -1],
    ["complex", "override", -0.5],
    ["standard", "turn_ok", 0.1],
    ["complex", "auto_retry", -0.2],
    ["standard", "explicit", 1],
    ["complex", "explicit", -1],
    ["standard", "judge_insufficient", -0.5],
    ["simple", "judge_overkill", -0.5],
    ["standard", "judge_ok", 0.1],
    ["simple", "verify_fail", -0.5],
    ["standard", "verify_pass", 0.5],
    ["complex", "turn_ok", 0.1],
    ["standard", "explicit", -1],
    ["nonexistent", "explicit", -1],
    ["complex", "explicit", Number.NaN],
    ["standard", "override", -0.5],
  ];
  const online = emptyLearning();
  const log = signals.map(([tier, source, reward], i) => ({
    v: 1 as const,
    kind: "outcome" as const,
    id: `d${i}`,
    ts: 1000 + i,
    tier,
    reward,
    source,
  }));
  for (const o of log) applyReward(online, cfg, { tier: o.tier, reward: o.reward, source: o.source, ts: o.ts });
  // As read back from JSONL: a NaN reward is written as null, and the reader leaves that line out.
  const reread = log.flatMap((o) => {
    const r = parseLogRecord(viaJson(o));
    return r?.kind === "outcome" ? [r] : [];
  });
  const replayed = replayOutcomes(reread, cfg);
  assert.deepEqual(replayed, online, "same state, bit for bit");
  assert.ok(
    online.tiers.get("complex")!.bias < 0 && online.tiers.get("complex")!.gate > 0,
    "the signals really did move something",
  );
  assert.equal(online.tiers.get("nonexistent"), undefined);
  assert.equal(online.updatedAt, 1015, "the ignored NaN reward did not even touch the timestamp");
});
test("exploration picks a neighbor tier only when enabled", () => {
  const c = { choice: "standard", confidence: 0.9, probabilities: { simple: 0.05, standard: 0.9, complex: 0.05 } };
  const r = select(c, cfgWith({ learning: { exploreRate: 0.5 } }), noLearning, () => 0);
  assert.equal(r.reason, "explore");
  assert.equal(r.tier, "simple");
  assert.equal(select(c, cfgWith({}), noLearning, () => 0).reason, "classified");
});
test("reserved names cannot become tiers, and file-supplied keys never reach Object.prototype", async () => {
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    assert.equal(isReservedName(name), true);
    assert.match(tierNameError(name, ["simple"]) ?? "", /reserved name/);
  }
  assert.equal(isReservedName("complex"), false);
  const { config, warnings } = validateConfig({
    tiers: [
      { name: "constructor", model: "auto" },
      { name: "simple", model: "auto" },
      { name: "complex", model: "auto" },
    ],
  });
  assert.deepEqual(
    config.tiers.map((t) => t.name),
    ["simple", "complex"],
  );
  assert.ok(warnings.some((w) => /"constructor" is a reserved name/.test(warningText(w))));

  // Learning: a hostile state file and a tier list that somehow holds a reserved name do no harm.
  const cfg = cfgWith({ learning: { minSamples: 0 } });
  const hostile = {
    ...cfg,
    tiers: [...cfg.tiers, { ...defined(cfg.tiers[2], "the third tier"), name: "constructor" }],
  };
  const s = parseLearning(
    JSON.parse(
      '{"v":1,"updatedAt":1,"tiers":{"constructor":{"bias":9,"gate":9,"n":9},"__proto__":{"bias":9},"complex":{"bias":0.2,"gate":0.1,"n":3,"rewardSum":0,"positive":0,"negative":0}}}',
    ),
  );
  // The names are kept, as keys of a Map and nothing more.
  assert.deepEqual([...s.tiers.keys()], ["constructor", "__proto__", "complex"]);
  applyReward(s, hostile, { tier: "constructor", reward: -1, source: "explicit", ts: 0 });
  applyReward(s, hostile, { tier: "complex", reward: -1, source: "explicit", ts: 0 });
  assert.deepEqual([...s.tiers.keys()].sort(), ["__proto__", "complex", "constructor", "simple", "standard"]);
  assert.equal(s.tiers.get("constructor")?.n, 10, "counted like any other name");
  assert.deepEqual(
    parseLearning(JSON.parse(JSON.stringify(serializeLearning(s)))),
    s,
    "and written and read back like any other",
  );
  for (const v of Object.values(tierParams(s, hostile).bias)) assert.ok(Number.isFinite(v), `bias ${v}`);
  assert.equal(typeof Object, "function");
  assert.equal(Object.hasOwn(Object, "n"), false, "Object itself was not used as a stats record");

  // Backtests: labels and logged tier names come from files.
  const judge = () =>
    Promise.resolve({
      source: "omp" as const,
      choice: "simple",
      confidence: 0.9,
      probabilities: null,
      latencyMs: 1,
    });
  const corpus = await corpusBacktest(
    [
      { prompt: "a", expected: "__proto__" },
      { prompt: "b", expected: "constructor" },
      { prompt: "c", expected: "complex" },
      { prompt: "d", expected: "no-such-tier" },
      { prompt: "e" },
    ],
    cfg,
    judge,
  );
  assert.deepEqual([corpus.labeled, corpus.unknownLabels, corpus.agree, corpus.ok], [1, 3, 0, 5]);
  assert.deepEqual([...corpus.confusion.keys()], ["complex"]);
  assert.equal(corpus.confusion.get("complex")?.get("simple"), 1);
  const decision = (classified: string) =>
    ({
      v: 1,
      kind: "decision",
      id: classified,
      ts: 1,
      excerpt: "some prompt",
      classified,
      selectedTier: classified,
      confidence: 0.9,
      probabilities: null,
      reason: "classified",
    }) as never;
  const live = await liveBacktest([decision("__proto__"), decision("constructor"), decision("complex")], cfg, judge);
  assert.deepEqual([...live.confusion.keys()].sort(), ["__proto__", "complex", "constructor"]);
  assert.equal(live.confusion.get("constructor")?.get("simple"), 1, "an odd logged name is counted like any other");
  assert.equal(Object.hasOwn(Object.prototype, "simple"), false, "Object.prototype is untouched");
  assert.equal(({} as Record<string, unknown>).simple, undefined);
  assert.equal(Object.hasOwn(Object, "simple"), false);
  const offline = offlineBacktest(
    [{ ...(decision("complex") as object), selectedTier: "constructor" } as never, decision("complex")],
    [],
    cfg,
    tierParams(s, cfg),
  );
  assert.deepEqual(
    [...offline.before],
    [
      ["constructor", 1],
      ["complex", 1],
    ],
  );
});
test("clean turns never move bias, however many; they only let a raised gate decay", () => {
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.5 } });
  const s = emptyLearning();
  for (let i = 0; i < 500; i++) applyReward(s, cfg, { tier: "simple", reward: 0.1, source: "turn_ok", ts: 0 });
  assert.equal(s.tiers.get("simple")!.n, 500);
  assert.deepEqual(tierParams(s, cfg), {
    bias: { simple: 0, standard: 0, complex: 0 },
    gates: { simple: 0, standard: 0, complex: 0 },
  });
  const c = { choice: "complex", confidence: 0.6, probabilities: { simple: 0.3, standard: 0.1, complex: 0.6 } };
  assert.equal(select(c, cfg, tierParams(s, cfg)).tier, "complex");
  // Overrides raise the complex gate and lower its bias; clean turns bring the gate back, never the bias.
  for (let i = 0; i < 10; i++) applyReward(s, cfg, { tier: "complex", reward: -0.5, source: "override", ts: 0 });
  const raised = s.tiers.get("complex")!.gate;
  const bias = s.tiers.get("complex")!.bias;
  assert.ok(raised > 0.09 && bias < 0, `gate ${raised}, bias ${bias}`);
  applyReward(s, cfg, { tier: "complex", reward: 0.1, source: "turn_ok", ts: 0 });
  assert.ok(
    Math.abs(raised - s.tiers.get("complex")!.gate - (cfg.learning.gateLr * 0.1) / 2) < 1e-12,
    "one clean turn lowers the gate by gateLr·weight/2",
  );
  for (let i = 0; i < 5000; i++) applyReward(s, cfg, { tier: "complex", reward: 0.1, source: "turn_ok", ts: 0 });
  assert.equal(s.tiers.get("complex")!.gate, 0, "the gate decays to zero and stops there");
  assert.equal(s.tiers.get("complex")!.bias, bias, "bias untouched by clean turns");
});
test("provider retries are statistics only: a busy complex tier is not starved by transient failures", () => {
  const cfg = cfgWith({});
  const s = emptyLearning();
  // 3000 routed turns on the complex tier, one in ten with a transient provider retry.
  for (let i = 0; i < 3000; i++)
    applyReward(s, cfg, {
      tier: "complex",
      reward: i % 10 === 0 ? -cfg.learning.retryNegativeWeight : cfg.learning.autoPositiveWeight,
      source: i % 10 === 0 ? "auto_retry" : "turn_ok",
      ts: 0,
    });
  assert.deepEqual(
    [s.tiers.get("complex")!.n, s.tiers.get("complex")!.negative],
    [3000, 300],
    "the retries are still counted",
  );
  assert.deepEqual(tierParams(s, cfg), {
    bias: { simple: 0, standard: 0, complex: 0 },
    gates: { simple: 0, standard: 0, complex: 0 },
  });
  const answer = { choice: "complex", confidence: 0.85, probabilities: { simple: 0.05, standard: 0.1, complex: 0.85 } };
  const sel = select(answer, cfg, tierParams(s, cfg));
  assert.deepEqual([sel.tier, sel.reason], ["complex", "classified"]);
});
test("a reward that is not a finite number is ignored, so one bad log line cannot poison learning", () => {
  const cfg = cfgWith({ learning: { minSamples: 0 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "complex", reward: -1, source: "explicit", ts: 0 });
  const before = structuredClone(s);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, "1"])
    applyReward(s, cfg, { tier: "complex", reward: bad as number, source: "explicit", ts: before.updatedAt });
  assert.deepEqual(s, before);
  const replayed = replayOutcomes(
    [
      { v: 1, kind: "outcome", id: "a", ts: 1, tier: "complex", source: "explicit" } as never,
      { v: 1, kind: "outcome", id: "b", ts: 2, tier: "complex", reward: -1, source: "explicit" as const },
    ],
    cfg,
  );
  assert.equal(replayed.tiers.get("complex")!.n, 1);
  for (const v of Object.values(tierParams(replayed, cfg).bias)) assert.ok(Number.isFinite(v), `bias ${v}`);
  assert.equal(
    select({ choice: "complex", confidence: 0.9, probabilities: null }, cfg, tierParams(replayed, cfg)).tier,
    "complex",
  );
});
test("judge verdicts are directional and cannot ratchet gates", () => {
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.1, gateLr: 0.1, judgeWeight: 0.5 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_insufficient", ts: 0 });
  assert.ok(s.tiers.get("standard")!.bias < 0 && s.tiers.get("complex")!.bias > 0, "insufficient shifts up");
  assert.equal(s.tiers.get("simple")?.bias ?? 0, 0);
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_overkill", ts: 0 });
  assert.ok(defined(s.tiers.get("simple"), "the simple tier's state").bias > 0, "overkill shifts down");
  // Mixed verdicts, many times: gates stay bounded, bias stays bounded and zero-sum.
  const mix = ["judge_insufficient", "judge_overkill", "judge_ok", "judge_ok", "judge_ok"] as const;
  for (let i = 0; i < 2000; i++) {
    const tier = defined(TIERS[i % 3], "a tier");
    const src = defined(mix[i % 5], "a verdict");
    applyReward(s, cfg, { tier, reward: src === "judge_ok" ? 0.1 : -0.5, source: src, ts: 0 });
  }
  const p = tierParams(s, cfg);
  for (const t of TIERS)
    assert.ok(
      p.gates[t] === 0 && Math.abs(defined(p.bias[t], `${t}'s bias`)) <= cfg.learning.maxBias,
      `${t} gate ${p.gates[t]} bias ${p.bias[t]}`,
    );
  // An explicit negative still raises the gate; judge_ok then decays it.
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  const raised = s.tiers.get("simple")!.gate;
  assert.ok(raised > 0);
  applyReward(s, cfg, { tier: "simple", reward: 0.1, source: "judge_ok", ts: 0 });
  assert.ok(s.tiers.get("simple")!.gate < raised);
});
