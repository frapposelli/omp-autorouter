// Laws that must hold for every input, tried on generated ones (fast-check; a failure is shrunk to the
// smallest input that breaks the law, and printed with the seed that reproduces it).
// The example-based tests say what the code does in the cases someone thought of; these say what it
// must never do in the ones nobody did.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import fc from "fast-check";
import { formatCandidate, parseCandidate } from "../src/domain/codes.ts";
import type { AutorouterConfig } from "../src/domain/config.ts";
import { DEFAULT_CONFIG, getPath, setPath, unsetPath, validateConfig } from "../src/domain/config.ts";
import { applyReward, parseLearning, replayOutcomes, serializeLearning, tierParams } from "../src/domain/learning.ts";
import { select } from "../src/domain/policy.ts";
import { parseLogRecord } from "../src/domain/records.ts";
import { cleanText, fitText, redact, textCost } from "../src/domain/textutil.ts";
import type { OutcomeRecord } from "../src/domain/types.ts";
import { encodeLine } from "../src/infra/gateway.ts";
import { Store } from "../src/infra/store.ts";
import type { Row } from "../src/view/report.ts";
import { cells, clip, fitRow, layoutRow, pad, sliceCells } from "../src/view/report.ts";
import { useSandbox, viaJson } from "./helpers.ts";

// `bun run mutants` fixes the seed, so that a planted fault is caught on every run or on none.
// Every other run draws a new one, and a failure prints it.
const seed = Number(process.env.FAST_CHECK_SEED);
if (Number.isInteger(seed)) fc.configureGlobal({ seed });

const box = useSandbox();

/** Text as a terminal can receive it: wide glyphs, emoji sequences, combining marks, controls, lone surrogates. */
const anyText = fc.oneof(
  fc.string({ unit: "grapheme" }),
  fc.string({ unit: "binary" }),
  fc
    .array(fc.constantFrom("a", "é", "e\u0301", "漢", "👩‍👩‍👧", "🇮🇹", "\u200b", "\x1b[31m", "\t", "\n", "\ud83d", " "), {
      maxLength: 40,
    })
    .map((parts) => parts.join("")),
);

/** Every setting of the default config, and every section: where a config file can put a value. */
function settingPaths(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [prefix];
  return [
    ...(prefix ? [prefix] : []),
    ...Object.entries(value).flatMap(([k, v]) => settingPaths(v, prefix ? `${prefix}.${k}` : k)),
  ];
}
const PATHS = [
  ...settingPaths(DEFAULT_CONFIG),
  ...[0, 1, 2, 3].flatMap((i) =>
    ["name", "model", "thinking", "criteria", "select", "select.maxCost"].map((k) => `tiers.${i}.${k}`),
  ),
];

/** A value someone might put at a setting: the right kind, the wrong kind, the edge of a range. */
const settingValue = fc.oneof(
  fc.jsonValue(),
  fc.double({ noNaN: true, min: -1e9, max: 1e9 }),
  fc.integer({ min: -5, max: 100_000 }),
  fc.constantFrom(
    "auto",
    "simple",
    "standard",
    "complex",
    "high",
    "off",
    "keep",
    "default",
    "escalate",
    "",
    "toString",
  ),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.boolean(),
);

/** A user config file: any number of settings set to anything. */
const userConfig = fc.array(fc.tuple(fc.constantFrom(...PATHS), settingValue), { maxLength: 12 }).map((edits) => {
  const user: Record<string, unknown> = {};
  for (const [path, value] of edits) setPath(user, path, value);
  // What a file can hold: JSON has no undefined and no -0.
  return viaJson(user);
});

/** The config the router would run with, given that file (as loadConfig builds it). */
function effective(user: Record<string, unknown>): AutorouterConfig {
  return validateConfig(user).config;
}

test("config: whatever a config file holds, the config the router runs with keeps its guarantees", () => {
  fc.assert(
    fc.property(userConfig, (user) => {
      const cfg = effective(user);
      const names = cfg.tiers.map((t) => t.name.toLowerCase());
      assert.ok(cfg.tiers.length >= 2, "at least two tiers");
      assert.equal(new Set(names).size, names.length, "tier names are unique, whatever their case");
      assert.ok(
        cfg.tiers.some((t) => t.name === cfg.routing.defaultTier),
        "the default tier is one of the tiers",
      );
      assert.ok(cfg.routing.minConfidence >= 0 && cfg.routing.minConfidence <= 1);
      assert.ok(cfg.evaluator.omp.timeoutMs > 0, "a judge request always has a deadline");
      assert.ok(cfg.learning.maxGate >= 0 && cfg.learning.maxGate <= 1);
      assert.ok(cfg.circuitBreaker.failureThreshold >= 1);
      for (const t of cfg.tiers)
        assert.ok(typeof t.criteria === "string" && t.criteria.length > 0, "every tier has criteria");
    }),
  );
});

test("config: validating is settled in one pass (the validated config validates to itself)", () => {
  fc.assert(
    fc.property(userConfig, (user) => {
      const once = effective(user);
      const again = validateConfig(structuredClone(once));
      assert.deepEqual(again.config, once);
      assert.deepEqual(
        again.warnings.filter((w) => w.fatal),
        [],
        "nothing left that would refuse an edit",
      );
    }),
  );
});

const segment = fc
  .stringMatching(/^[A-Za-z_][A-Za-z0-9_-]{0,8}$/)
  .filter((s) => !["__proto__", "constructor", "prototype"].includes(s));

test("config paths: a value set at a path is read back from it, and unset removes it", () => {
  fc.assert(
    fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), fc.jsonValue(), (segments, value) => {
      const path = segments.join(".");
      const obj: Record<string, unknown> = {};
      setPath(obj, path, value);
      assert.deepEqual(getPath(obj, path), value);
      assert.equal(unsetPath(obj, path), true);
      assert.equal(getPath(obj, path), undefined);
    }),
  );
});

test("config paths: no path, however it is spelled, reaches Object.prototype", () => {
  const hostile = fc.array(
    fc.oneof(segment, fc.constantFrom("__proto__", "constructor", "prototype", "0", ""), fc.string()),
    {
      minLength: 1,
      maxLength: 4,
    },
  );
  fc.assert(
    fc.property(hostile, fc.jsonValue(), (segments, value) => {
      const before = Object.getOwnPropertyNames(Object.prototype).length;
      try {
        setPath({}, segments.join("."), value);
      } catch {
        // Refusing the path is the other allowed outcome.
      }
      assert.equal(Object.getOwnPropertyNames(Object.prototype).length, before);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }),
  );
});

const TIERS = DEFAULT_CONFIG.tiers.map((t) => t.name);
/**
 * Evenly spread over a range, in steps of a thousandth. Not fc.double: that is even over the *bit
 * patterns* of doubles, so nearly every value it gives is within a hair of zero, and a law about a
 * threshold in the middle of the range is never tried near the threshold.
 */
const between = (min: number, max: number) =>
  fc.integer({ min: Math.round(min * 1000), max: Math.round(max * 1000) }).map((n) => n / 1000);
const probability = between(0, 1);

test("policy: the selection is always one of the tiers or 'keep', with a confidence that is a probability", () => {
  const classification = fc.record({
    choice: fc.constantFrom(...TIERS, "not-a-tier"),
    confidence: probability,
    probabilities: fc.option(fc.dictionary(fc.constantFrom(...TIERS, "not-a-tier"), probability), { nil: null }),
  });
  const params = fc.record({
    bias: fc.dictionary(fc.constantFrom(...TIERS), between(-1.5, 1.5)),
    gates: fc.dictionary(fc.constantFrom(...TIERS), probability),
  });
  const policy = fc.record({
    onUncertain: fc.constantFrom("keep", "default", "escalate"),
    minConfidence: probability,
    exploreRate: probability,
    learning: fc.boolean(),
    roll: fc.option(probability, { nil: undefined }),
  });
  fc.assert(
    fc.property(classification, params, policy, (c, p, policy) => {
      const cfg = effective({
        routing: { onUncertain: policy.onUncertain, minConfidence: policy.minConfidence },
        learning: { enabled: policy.learning, exploreRate: policy.exploreRate },
      });
      const roll = policy.roll;
      const s = select(c, cfg, p, roll === undefined ? undefined : () => roll);
      assert.ok(s.tier === null || TIERS.includes(s.tier), `tier ${s.tier}`);
      assert.ok(TIERS.includes(s.adjustedChoice));
      assert.ok(s.adjustedConfidence >= 0 && s.adjustedConfidence <= 1, `confidence ${s.adjustedConfidence}`);
      assert.equal(s.tier === null, s.reason === "uncertain:keep", "only 'uncertain: keep' leaves the model alone");
      if (s.reason === "classified") {
        assert.equal(s.tier, s.adjustedChoice);
        assert.ok(s.adjustedConfidence >= s.gate, "a classified decision cleared its gate");
      }
      if (roll === undefined) assert.notEqual(s.reason, "explore", "no randomness given, no exploration");
      if (s.reason === "uncertain:escalate") {
        const from = TIERS.indexOf(s.adjustedChoice);
        assert.equal(
          s.tier,
          TIERS[Math.min(TIERS.length - 1, from + 1)],
          "escalate: one tier up, or stay on the top one",
        );
      }
      // Nothing learned and a bare answer from the judge: the answer stands as it was given.
      const bare = !policy.learning && c.probabilities === null && TIERS.includes(c.choice);
      if (bare && c.confidence > 1 / TIERS.length + 0.001) {
        assert.equal(s.adjustedChoice, c.choice);
        assert.ok(Math.abs(s.adjustedConfidence - c.confidence) < 1e-6, `${s.adjustedConfidence} for ${c.confidence}`);
      }
    }),
    { numRuns: 500 },
  );
});

const outcome = fc.record({
  v: fc.constant(1 as const),
  kind: fc.constant("outcome" as const),
  id: fc.string({ maxLength: 6 }),
  ts: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  tier: fc.constantFrom(...TIERS, "gone"),
  reward: fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom(-1, 1) },
    { weight: 2, arbitrary: between(-3, 3) },
    { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 0) },
  ),
  source: fc.constantFrom(
    "explicit" as const,
    "override" as const,
    "turn_ok" as const,
    "auto_retry" as const,
    "judge_ok" as const,
    "judge_insufficient" as const,
    "judge_overkill" as const,
  ),
}) satisfies fc.Arbitrary<OutcomeRecord>;

test("learning: whatever outcomes arrive, bias and gate stay inside their limits and the counts add up", () => {
  fc.assert(
    // The limits are only reached by large steps in one direction: rates at their maximum and whole
    // rewards are made likely, and there are runs enough for a missing limit to be met every time.
    fc.property(
      fc.array(outcome, { maxLength: 60 }),
      fc.integer({ min: 0, max: 3 }),
      fc.oneof(fc.constant(1), between(0, 1)),
      fc.oneof(fc.constant(1), between(0, 1)),
      (outcomes, minSamples, lr, gateLr) => {
        const cfg = effective({ learning: { minSamples, lr, gateLr } });
        const s = replayOutcomes(outcomes, cfg);
        const L = cfg.learning;
        for (const [name, t] of s.tiers) {
          assert.ok(TIERS.includes(name), "only configured tiers are learned about");
          assert.ok(Math.abs(t.bias) <= L.maxBias + 1e-12, `bias ${t.bias}`);
          assert.ok(t.gate >= 0 && t.gate <= L.maxGate, `gate ${t.gate}`);
          assert.ok(Number.isFinite(t.rewardSum));
          const counted = outcomes.filter((o) => o.tier === name && Number.isFinite(o.reward));
          assert.equal(t.n, counted.length);
          assert.equal(t.positive + t.negative, counted.filter((o) => o.reward !== 0).length);
        }
        const p = tierParams(s, cfg);
        assert.deepEqual(Object.keys(p.bias), TIERS);
      },
    ),
    { numRuns: 500 },
  );
});

test("learning: stopping and restarting anywhere changes nothing (saved state continues as the live one would)", () => {
  fc.assert(
    fc.property(fc.array(outcome, { maxLength: 40 }), fc.nat(40), between(0, 1), (outcomes, at, rate) => {
      const cfg = effective({ learning: { minSamples: 2, lr: rate, gateLr: rate } });
      const cut = Math.min(at, outcomes.length);
      // Up to the cut, then through the file (JSON text) and on.
      const saved: unknown = JSON.parse(JSON.stringify(serializeLearning(replayOutcomes(outcomes.slice(0, cut), cfg))));
      const resumed = parseLearning(saved);
      for (const o of outcomes.slice(cut)) applyReward(resumed, cfg, o);
      assert.deepEqual(serializeLearning(resumed), serializeLearning(replayOutcomes(outcomes, cfg)));
    }),
  );
});

test("width: clip, pad and sliceCells keep their promise in terminal cells for any text", () => {
  fc.assert(
    fc.property(anyText, fc.integer({ min: 0, max: 60 }), (text, width) => {
      assert.ok(cells(clip(text, width)) <= width, `clip to ${width}: ${cells(clip(text, width))}`);
      const cut = sliceCells(text, width);
      assert.ok(cells(cut) <= width && text.startsWith(cut), "sliceCells is a prefix that fits");
      assert.ok(cells(pad(text, width)) >= width && pad(text, width).startsWith(text), "pad only adds");
    }),
  );
});

test("width: a row is never drawn wider than the terminal, whatever its segments hold", () => {
  const segments = fc.array(fc.tuple(anyText, fc.boolean()), { maxLength: 6 });
  fc.assert(
    fc.property(segments, fc.integer({ min: 1, max: 80 }), (parts, width) => {
      const row = parts.map(([t, fill]) => ({ t, fill }));
      const drawn = (r: Row) => r.reduce((n, s) => n + cells(s.t), 0);
      assert.ok(drawn(layoutRow(row, width)) <= width, `laid out: ${drawn(layoutRow(row, width))} cells in ${width}`);
      assert.equal(drawn(fitRow(row, width)), width, "fitted: exactly the width");
    }),
  );
});

test("text: cleaned text is one line of visible characters, within its cap, and cleaning it again changes nothing", () => {
  fc.assert(
    fc.property(anyText, fc.integer({ min: 1, max: 200 }), (text, max) => {
      const clean = cleanText(text, max);
      assert.doesNotMatch(clean, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
      assert.ok(clean.length <= max, `${clean.length} > ${max}`);
      assert.equal(cleanText(clean, max), clean);
    }),
  );
});

test("text: fitText never costs more on the wire than the budget it was given", () => {
  fc.assert(
    // Characters that cost more in JSON than they count for in length, and budgets around the text's size.
    fc.property(
      fc.array(fc.constantFrom("a", '"', "\\", "\n", "\u0001", "漢", "👩‍👩‍👧", " "), { maxLength: 300 }),
      between(0, 2.5),
      (chars, ratio) => {
        const text = chars.join("");
        const budget = Math.floor(text.length * ratio);
        const fitted = fitText(text, budget);
        assert.ok(textCost(fitted) <= Math.max(0, budget), `cost ${textCost(fitted)} > ${budget}`);
      },
    ),
  );
});

test("redact: scrubbing is settled in one pass, and a token is gone wherever it sits in the text", () => {
  const token = fc.constantFrom(
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
    "glpat-abcdefghijklmnopqrst",
    "hf_abcdefghijklmnopqrstuvwx",
    "AKIAIOSFODNN7EXAMPLE",
  );
  const words = fc.array(
    fc.constantFrom("the", "token", "is", "here:", "fix", "this", "=", "\n", '"', "(", ")", "é", "漢"),
    {
      maxLength: 12,
    },
  );
  fc.assert(
    fc.property(words, token, words, fc.constantFrom(" ", "\n", '"', "="), (before, secret, after, sep) => {
      const text = `${before.join(" ")}${sep}${secret}${sep}${after.join(" ")}`;
      const once = redact(text);
      assert.ok(!once.includes(secret), once);
      assert.equal(redact(once), once);
    }),
  );
  fc.assert(fc.property(anyText, (text) => assert.equal(redact(redact(text)), redact(text))));
});

test("gateway lines: any JSON value is one line that reads back as itself", () => {
  fc.assert(
    // Strings with what breaks a line reader: the two Unicode separators, a newline, quotes, half a surrogate pair.
    fc.property(
      fc.jsonValue({ stringUnit: fc.constantFrom("a", "\u2028", "\u2029", "\n", "\r", '"', "\\", "漢", "\ud83d") }),
      (value) => {
        const line = encodeLine(value);
        assert.equal(line.indexOf("\n"), line.length - 1, "one line");
        assert.doesNotMatch(line, /[\u2028\u2029]/);
        // What JSON itself gives back for the value (-0 becomes 0).
        assert.deepEqual(JSON.parse(line), JSON.parse(JSON.stringify(value)));
      },
    ),
  );
});

test("log codes: a candidate reads back as it was written", () => {
  const rejected = fc.constantFrom(
    undefined,
    "no fit" as const,
    "unavailable" as const,
    "circuit open" as const,
    "context" as const,
  );
  // A spec is a model id, a role alias or "auto". It has no space, so it cannot end in " (context)",
  // though it may well end in "(context)".
  const spec = fc
    .tuple(
      fc.stringMatching(/^[@A-Za-z0-9][A-Za-z0-9._:/()@-]{0,30}$/),
      fc.constantFrom("", "(context)", "(unavailable)"),
    )
    .map(([base, tail]) => base + tail);
  fc.assert(
    fc.property(spec, rejected, (s, why) => {
      const candidate = why ? { spec: s, rejected: why } : { spec: s };
      assert.deepEqual(parseCandidate(formatCandidate(candidate)), candidate);
    }),
  );
});

test("log: any objects appended are read back in order, and a line of any shape is a record or is left out", () => {
  let run = 0;
  fc.assert(
    fc.property(fc.array(fc.dictionary(fc.string(), fc.jsonValue()), { maxLength: 8 }), (records) => {
      const store = new Store(box.stateDir);
      const name = `run-${run++}.jsonl`;
      for (const r of records) store.appendJsonl(name, r);
      const back = store.readJsonl(name, (raw) => raw);
      assert.deepEqual(back, JSON.parse(JSON.stringify(records)));
      for (const raw of back) {
        const parsed = parseLogRecord(raw);
        assert.ok(parsed === undefined || parsed.kind === "decision" || parsed.kind === "outcome");
      }
    }),
    { numRuns: 50 },
  );
});
