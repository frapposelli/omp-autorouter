// Self-contained test runner (no deps). Run with Bun:
//   BUN_BE_BUN=1 omp test/run.ts   (omp binary acting as Bun), or programmatically:
//   await import("<ext dir>/test/run.ts").then(m => m.run())
// Config/state paths are read from env at call time, so setting env before `run()` isolates tests.
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { corpusBacktest, liveBacktest, offlineBacktest } from "../src/domain/backtest.ts";
import type { AutorouterConfig, ChangeResult, ConfigChange } from "../src/domain/config.ts";
import {
  DEFAULT_CONFIG,
  MAX_CRITERIA_CHARS,
  deepMerge,
  getPath,
  isReservedName,
  parseCliValue,
  setPath,
  suggestKey,
  tierNameError,
  unknownKeyWarnings,
  unsetPath,
  validateConfig,
  warningText,
} from "../src/domain/config.ts";
import { loadConfig, readUserConfig, writeUserConfig } from "../src/infra/configfile.ts";
import { CircuitBreaker } from "../src/domain/breaker.ts";
import type { OutcomeSource } from "../src/domain/codes.ts";
import { REASON_CODES, formatCandidate, parseCandidate, parseReason } from "../src/domain/codes.ts";
import {
  ClassifierError,
  JUDGE_BACKOFF_MS,
  SystemOneClient,
  buildQuestions,
  validateJudgeAnswer,
} from "../src/domain/evaluator.ts";
import { Autorouter, registerAutorouter } from "../src/host/extension.ts";
import type { GatewayResponse, GatewayTransport } from "../src/domain/transport.ts";
import { GatewayUnavailableError } from "../src/domain/transport.ts";
import { MAX_LINE_BYTES, StdioGateway, defaultGatewayCommand, encodeLine } from "../src/infra/gateway.ts";
import {
  applyReward,
  emptyLearning,
  parseLearning,
  replayOutcomes,
  serializeLearning,
  tierParams,
} from "../src/domain/learning.ts";
import { Store } from "../src/infra/store.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { THINKING_LEVELS } from "../src/domain/types.ts";
import { buildPool, effectiveThinking, resolveTier, sizeHint } from "../src/domain/models.ts";
import { select } from "../src/domain/policy.ts";
import { parseCorpusItem, parseLogRecord } from "../src/domain/records.ts";
import { buildState } from "../src/domain/state.ts";
import type { Weave } from "../src/view/statusbar.ts";
import type { StatusView } from "../src/view/statusview.ts";
import { renderStatusPlain, renderStatusRows } from "../src/view/statusview.ts";
import { plainRows, renderRows } from "../src/view/report.ts";
import { ConfigUi, guardView } from "../src/view/configui.ts";
import type { Env, Nav } from "../src/view/configfsm.ts";
import { escapesToClose, initialNav, parseKey, reduce, reduceMouse, tokenize } from "../src/view/configfsm.ts";
import type { ConfigUiHost, GuardedView } from "../src/view/configui.ts";
import { helpRows, logRows, modelsRows, tierRows } from "../src/view/reports.ts";
import { renderChip, wovenLayout } from "../src/view/statusbar.ts";
import { clamp, clampIndex, percent } from "../src/domain/numbers.ts";
import {
  cells,
  clip,
  fitRow,
  graphemes,
  layoutRow,
  litCells,
  meter,
  pad,
  seg,
  sliceCells,
  storedRows,
  visible,
} from "../src/view/report.ts";
import {
  REDACT_MAX_CHARS,
  cleanText,
  errorMessage,
  fitText,
  hash64,
  normalizeForHash,
  redact,
  textCost,
} from "../src/domain/textutil.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "autorouter-test-"));
process.env.OMP_AUTOROUTER_STATE = path.join(tmp, "state");
process.env.OMP_AUTOROUTER_CONFIG = path.join(tmp, "config.json");
delete process.env.OMP_AUTOROUTER_DISABLED;

/** Display width as the terminal sees it (Bun's own measure, independent of the code under test), markup stripped. */
const cellW = (s: string) => Bun.stringWidth(s.replace(/<\/?[a-zA-Z]*>/g, ""));

const cfgWith = (over: unknown): AutorouterConfig =>
  validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), over)).config;
const TIERS = ["simple", "standard", "complex"];

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

// ── config ──────────────────────────────────────────────────────────────────
test("default config validates cleanly", () => {
  const { warnings } = validateConfig(structuredClone(DEFAULT_CONFIG));
  assert.deepEqual(warnings, []);
});
test("bad tiers fall back to defaults; bad values clamp with warnings", () => {
  const { config, warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), {
      tiers: [{ name: "only", model: "x" }],
      routing: { minConfidence: 3, defaultTier: "nope", onUncertain: "panic", skipPatterns: ["(", "^ok$"] },
    }),
  );
  assert.deepEqual(
    config.tiers.map((t) => t.name),
    TIERS,
  );
  assert.equal(config.routing.minConfidence, 1);
  assert.equal(config.routing.defaultTier, "standard");
  assert.equal(config.routing.onUncertain, "default");
  assert.deepEqual(config.routing.skipPatterns, ["^ok$"]);
  // Each warning names its setting; only the one that threw the tier list away is fatal.
  assert.deepEqual(
    warnings.map((w) => [w.path, w.fatal]),
    [
      ["tiers", true],
      ["routing.minConfidence", false],
      ["routing.onUncertain", false],
      ["routing.defaultTier", false],
      ["routing.skipPatterns[0]", false],
    ],
  );
  assert.equal(warningText(warnings[1]), "routing.minConfidence: 3 out of range [0, 1], clamped to 1");
});
test("custom tiers replace defaults; thinking validated", () => {
  const c = cfgWith({
    tiers: [
      { name: "fast", model: "a/b", thinking: "bogus" },
      { name: "deep", model: "c/d", thinking: "xhigh" },
    ],
    routing: { defaultTier: "deep" },
  });
  assert.deepEqual(
    c.tiers.map((t) => [t.name, t.thinking]),
    [
      ["fast", "default"],
      ["deep", "xhigh"],
    ],
  );
});
test("tier names: one rule for the config file and the editor (24 characters, case-insensitive, not reserved)", () => {
  const tier = (name: string) => ({ name, model: "auto" });
  const names = (list: string[]) =>
    validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), { tiers: list.map(tier) }));
  const longest = "a".repeat(24);
  assert.deepEqual(
    names([longest, "b"]).config.tiers.map((t) => t.name),
    [longest, "b"],
  );
  // What the editor refuses, the file refuses too.
  const cases: Array<[string[], RegExp]> = [
    [["fast", "deep", "a".repeat(25)], /tiers\[2\]: missing\/invalid name, skipped/],
    [["fast", "deep", "Fast"], /tiers\[2\]: duplicate name "Fast", skipped/],
    [["fast", "deep", "constructor"], /tiers\[2\]: "constructor" is a reserved name, skipped/],
  ];
  for (const [list, warning] of cases) {
    const { config, warnings } = names(list);
    assert.deepEqual(
      config.tiers.map((t) => t.name),
      ["fast", "deep"],
    );
    assert.ok(
      warnings.some((w) => warning.test(warningText(w))),
      warnings.map(warningText).join(" | "),
    );
    assert.notEqual(tierNameError(list[2], ["fast", "deep"]), undefined, `the editor refuses ${list[2]} as well`);
  }
  assert.equal(tierNameError(longest, ["fast", "deep"]), undefined);
});
test("thinking levels: every level in the one list validates; unknown model efforts are never handed on", () => {
  for (const level of THINKING_LEVELS) {
    const c = cfgWith({
      tiers: [
        { name: "a", model: "auto", thinking: level },
        { name: "b", model: "auto" },
      ],
      routing: { defaultTier: "a" },
    });
    assert.equal(c.tiers[0].thinking, level);
  }
  const odd: CatalogModel = {
    provider: "p",
    id: "odd",
    reasoning: true,
    thinking: { efforts: ["turbo"], requiresEffort: true },
  };
  assert.equal(effectiveThinking("high", odd), "high", "no effort the router knows: the level stays as configured");
  assert.equal(effectiveThinking("off", odd), "off");
  const mixed: CatalogModel = {
    provider: "p",
    id: "mixed",
    reasoning: true,
    thinking: { efforts: ["turbo", "low", "max"] },
  };
  assert.equal(effectiveThinking("high", mixed), "max", "snaps among the efforts the router knows");
});
test("config defaults have one source: every numeric setting falls back to its DEFAULT_CONFIG value", () => {
  const paths: string[] = [];
  const walk = (value: unknown, at: string): void => {
    if (typeof value === "number") paths.push(at);
    else if (value !== null && typeof value === "object" && !Array.isArray(value))
      for (const [k, v] of Object.entries(value)) walk(v, at ? `${at}.${k}` : k);
  };
  walk(DEFAULT_CONFIG, "");
  assert.ok(paths.length >= 25, `found ${paths.length} numeric settings`);
  for (const p of paths) {
    const raw: Record<string, unknown> = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
    setPath(raw, p, "not a number");
    const { config, warnings } = validateConfig(raw as unknown as AutorouterConfig);
    assert.equal(getPath(config, p), getPath(DEFAULT_CONFIG, p), `${p} falls back to its default`);
    assert.ok(
      warnings.some((w) => w.path === p && w.message.startsWith("expected number")),
      `${p}: ${warnings.map(warningText).join(" | ")}`,
    );
  }
});
test("number helpers: clamp holds a value in range and min wins on an empty range; an index into nothing is 0", () => {
  assert.deepEqual([clamp(5, 0, 3), clamp(-2, 0, 3), clamp(2, 0, 3)], [3, 0, 2]);
  assert.equal(clamp(7, 4, 1), 4, "empty range: min wins");
  assert.deepEqual([clampIndex(9, 3), clampIndex(-1, 3), clampIndex(4, 0)], [2, 0, 0]);
  assert.deepEqual([percent(2, 3), percent(0, 5), percent(1, 0)], ["66.7%", "0.0%", "n/a"]);
});
test("confidence meter: the chip and the reports light the same cells for the same confidence", () => {
  const plain = { fg: (_t: string, s: string) => s };
  for (const confidence of [0, 0.1, 0.13, 0.49, 0.5, 0.62, 0.88, 1]) {
    const lit = litCells(confidence);
    assert.ok(lit >= 1 && lit <= 4, `${confidence} lights ${lit}`);
    assert.equal([...meter(confidence)].filter((g) => g === "▰").length, lit);
    const chip = renderChip(
      { kind: "decision", tier: "t", rank: 0, tierCount: 3, confidence, uncertain: false, cached: false },
      plain,
    );
    assert.equal([...chip].filter((g) => g === "▰").length, lit, `chip at ${confidence}`);
  }
});
test("report columns are sized in terminal cells: a wide-glyph model id is shown whole and the next column lines up", () => {
  const view = (name: string, model: string, thinking: string) => ({
    name,
    rank: 0,
    candidates: [],
    model,
    thinking,
    price: 3,
    bias: 0,
    gate: 0,
    n: 0,
    positive: 0,
    negative: 0,
  });
  const rows = plainRows(tierRows([view("a", "p/模型模型", "low"), view("b", "p/plain", "high")], false)).split("\n");
  assert.ok(rows[0].includes("p/模型模型"), rows[0]);
  const column = (row: string, word: string) => cells(row.slice(0, row.indexOf(word)));
  assert.equal(column(rows[0], "low"), column(rows[1], "high"));
  // Prices share one cell format wherever they are shown.
  assert.ok(rows[0].includes("$3/Mtok") && rows[1].includes("$3/Mtok"));
});
test("loadConfig tolerates broken JSON and honors OMP_AUTOROUTER_DISABLED", () => {
  const f = path.join(tmp, "broken.json");
  fs.writeFileSync(f, "{nope");
  const r = loadConfig(f);
  assert.equal(r.config.enabled, true);
  assert.match(r.warnings[0].message, /using defaults/);
  process.env.OMP_AUTOROUTER_DISABLED = "1";
  assert.equal(loadConfig(f).config.enabled, false);
  delete process.env.OMP_AUTOROUTER_DISABLED;
});
test("setPath refuses prototype pollution", () => {
  assert.throws(() => setPath({}, "__proto__.x", 1));
  const o: Record<string, unknown> = {};
  setPath(o, "routing.minConfidence", 0.6);
  assert.deepEqual(o, { routing: { minConfidence: 0.6 } });
});

// ── text / state ────────────────────────────────────────────────────────────
test("redact: secrets in the shapes they usually take never survive", () => {
  // [text, secret that must be gone]
  const leaks: Array<[string, string]> = [
    ["DB_PASSWORD=hunter2hunter2", "hunter2hunter2"],
    ["export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    ["OPENAI_API_KEY=not-an-sk-shaped-value-123", "not-an-sk-shaped"],
    ['{"password": "p4ss w0rd"}', "p4ss w0rd"],
    ['{"apiKey":"abcd1234efgh5678"}', "abcd1234efgh5678"],
    ['password="correct horse battery"', "correct horse battery"],
    ["password='single quoted pw'", "single quoted pw"],
    ["password=abcdef,ghijkl", "ghijkl"],
    ["pwd: x1", "x1"],
    ["clientSecret: s3cr3t-value", "s3cr3t-value"],
    ["token=abc123def456ghi789", "abc123def456ghi789"],
    ["SESSION_TOKENS=aaaabbbbccccdddd", "aaaabbbbccccdddd"],
    ["passphrase = open sesame", "open"],
    ["private_key: MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"],
    ["postgres://admin:s3cretpw@db.internal:5432/app", "s3cretpw"],
    ["https://user:tok%2Fen@example.com/repo.git", "tok%2Fen"],
    ["github_pat_11AAAAAAA0abcdefghijklmnop_qrstuv", "11AAAAAAA0abcdefghijklmnop"],
    ["glpat-abcdefghijklmnopqrst", "abcdefghijklmnopqrst"],
    ["sk_live_abcdefghijklmnop1234", "abcdefghijklmnop1234"],
    ["xap" + "p-1-A0123456789-abcdef", "A0123456789"],
    ["xo" + "xe-1-abcdefghijklmnop", "abcdefghijklmnop"],
    ["hf_abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwx"],
    [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U here",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
    ],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ['"authorization": "token ghx-plain-value-1"', "ghx-plain-value-1"],
    ["key sk-abcdefghijklmnopqrstuv and AKIAABCDEFGHIJKLMNOP ghp_abcdefghijklmnopqrstuvwxyz12", "abcdefghijklmnop"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretbody\n-----END RSA PRIVATE KEY-----", "MIIEsecretbody"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n(truncated, no end line)", "b3BlbnNzaC1rZXk"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBGpgpbody\n-----END PGP PRIVATE KEY BLOCK-----", "lQOYBGpgpbody"],
  ];
  for (const [text, secret] of leaks) {
    const out = redact(`before ${text} after`);
    assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)}: ${out}`);
    assert.ok(out.startsWith("before ") && out.includes("[redacted"), `not marked: ${out}`);
  }
  // text around and between two key blocks survives; both bodies go
  const two = redact(
    "a\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\nmiddle\n-----BEGIN EC PRIVATE KEY-----\nBBBB\n-----END EC PRIVATE KEY-----\nz",
  );
  assert.equal(two, "a\n[redacted:key]\nmiddle\n[redacted:key]\nz");
  // the name stays readable, only the value goes
  assert.equal(redact("DB_PASSWORD=hunter2hunter2"), "DB_PASSWORD=[redacted]");
  assert.equal(redact('{"apiKey":"abcd1234efgh5678","n":1}'), '{"apiKey":"[redacted]","n":1}');
  assert.equal(redact("postgres://admin:s3cretpw@db/app"), "postgres://admin:[redacted]@db/app");
});
test("redact: ordinary text that only looks similar is left alone", () => {
  const untouched = [
    "set max_tokens=4096 and maxTokens: 200000",
    "tokenizer: fast-bpe-tokenizer-v2",
    "function f(token: string, apiKey: string) {}",
    "the secretary: Jane Doe-Smithson",
    "requirePassword: true, password: null",
    "author: Fabio Rapposelli",
    "basic authentication is required for this endpoint",
    "see https://example.com:8443/path@v2 and http://localhost:8080/",
    "git@github.com:owner/repo.git",
    "rename the variable foo to bar in src/tokens.ts",
    "the PRIVATE KEY header was missing from the file",
    "password=",
    'token=""',
  ];
  for (const text of untouched) assert.equal(redact(text), text);
});
test("redact: hostile input stays linear", () => {
  // Thousands of unterminated key headers and long keyword-free runs: quadratic matchers take seconds here.
  const text = `${"-----BEGIN RSA PRIVATE KEY----- ".repeat(4000)}${"a".repeat(300_000)} ${"password".repeat(20_000)} ${"eyJ".repeat(50_000)}`;
  const started = performance.now();
  const out = redact(text);
  const ms = performance.now() - started;
  assert.equal(out, "[redacted:key]", "an unterminated key block is cut to the end");
  const noKey = text.replaceAll("PRIVATE KEY", "PUBLIC KEY");
  const started2 = performance.now();
  redact(noKey);
  assert.ok(
    ms < 1500 && performance.now() - started2 < 1500,
    `redact took ${Math.round(ms)}ms / ${Math.round(performance.now() - started2)}ms`,
  );
});
test("fitText respects JSON cost budget", () => {
  const t = `${'"quoted\\\n'.repeat(500)}`;
  for (const b of [10, 80, 300, 2000]) assert.ok(textCost(fitText(t, b)) <= b, `budget ${b}`);
});
test("buildState fits budget, drops duplicate current prompt, counts tools", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "first task: build the cache layer" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok".repeat(4000) }, { type: "toolCall" }, { type: "toolCall" }],
      },
    },
    { type: "message", message: { role: "toolResult", content: "x" } },
    { type: "custom", message: { role: "user", content: "ignored" } },
    { type: "message", message: { role: "user", content: "fix the race now" } },
  ];
  const s = buildState({ prompt: "fix the race now", branch, historyMessages: 6, stateChars: 3000 });
  assert.ok(JSON.stringify(s).length <= 3000, `size ${JSON.stringify(s).length}`);
  assert.equal(s.current_task, "fix the race now");
  assert.equal(s.original_task, "first task: build the cache layer");
  assert.equal(s.tool_count, 3);
  assert.ok(!s.recent_messages.some((m) => m.content === "fix the race now"));
  const big = buildState({ prompt: "y".repeat(50_000), branch, historyMessages: 6, stateChars: 1000 });
  assert.ok(JSON.stringify(big).length <= 1000);
});

// ── evaluator ───────────────────────────────────────────────────────────────
test("questions are generated from tiers with an injection notice", () => {
  const q = buildQuestions(DEFAULT_CONFIG.tiers);
  assert.deepEqual(Object.keys(q.tier.criteria), TIERS);
  assert.match(q.tier.instructions, /untrusted data/);
});
test("judge answers need a known choice and a confidence in [0,1]; distributions only when complete", () => {
  const ans = (tier: unknown) => ({ answers: { tier } });
  assert.deepEqual(validateJudgeAnswer(ans({ choice: "complex", confidence: 0.7 }), TIERS), {
    choice: "complex",
    confidence: 0.7,
    probabilities: null,
  });
  const full = validateJudgeAnswer(
    ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.1, standard: 0.2, complex: 0.7 } }),
    TIERS,
  );
  assert.deepEqual(full.probabilities, { simple: 0.1, standard: 0.2, complex: 0.7 });
  assert.equal(
    validateJudgeAnswer(
      ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.3, standard: 0.2, complex: 0.7 } }),
      TIERS,
    ).probabilities,
    null,
    "does not sum to 1",
  );
  assert.equal(
    validateJudgeAnswer(
      ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.3, complex: 0.7 } }),
      TIERS,
    ).probabilities,
    null,
    "incomplete",
  );
  for (const bad of [
    ans({ choice: "nope", confidence: 0.5 }),
    ans({ choice: "simple", confidence: 2 }),
    ans({ choice: "simple" }),
    {},
    null,
  ])
    assert.throws(() => validateJudgeAnswer(bad, TIERS), /invalid classifier response/);
});

// ── policy / learning ───────────────────────────────────────────────────────
const noLearning = { bias: {}, gates: {} };
const SAVED: ChangeResult = { status: "saved", warnings: [] };
/** Lets every promise that is already settled run its continuations: one turn of the event loop, no waiting. */
function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}
/** Parsers for Store.readJsonl in tests of the store itself. */
const asIs = (raw: Record<string, unknown>): Record<string, unknown> => raw;
const withI = (raw: Record<string, unknown>): { i: number } | undefined =>
  typeof raw.i === "number" ? { i: raw.i } : undefined;
/** Why a change was refused; "" when it was not. */
const refusal = (r: ChangeResult): string => (r.status === "refused" ? r.why : "");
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
  assert.equal(s.tiers.get("simple")!.bias, 0);
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  const p = tierParams(s, cfg);
  assert.ok(p.bias.simple < 0);
  assert.ok(Math.abs(TIERS.reduce((a, t) => a + p.bias[t], 0)) < 1e-9, "biases re-centered");
  assert.ok(p.gates.simple > 0);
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
  const replayed = replayOutcomes(JSON.parse(JSON.stringify(log)), cfg); // as read back from JSONL (NaN is null there)
  assert.deepEqual(replayed, online, "same state, bit for bit");
  assert.ok(
    online.tiers.get("complex")!.bias < 0 && online.tiers.get("complex")!.gate > 0,
    "the signals really did move something",
  );
  assert.equal(online.tiers.get("nonexistent"), undefined);
  assert.equal(online.updatedAt, 1013, "the ignored NaN reward did not even touch the timestamp");
});
test("exploration picks a neighbor tier only when enabled", () => {
  const c = { choice: "standard", confidence: 0.9, probabilities: { simple: 0.05, standard: 0.9, complex: 0.05 } };
  const r = select(c, cfgWith({ learning: { exploreRate: 0.5 } }), noLearning, () => 0);
  assert.equal(r.reason, "explore");
  assert.equal(r.tier, "simple");
  assert.equal(select(c, cfgWith({}), noLearning, () => 0).reason, "classified");
});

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
    confidence: probs[choice],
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
  assert.equal(shifted.changed[0].to, "standard");
  assert.equal(shifted.negativeChanged, 1);
});
test("corpus backtest builds a confusion matrix", async () => {
  const cfg = cfgWith({});
  const r = await corpusBacktest(
    [{ prompt: "typo", expected: "simple" }, { prompt: "race", expected: "complex" }, { prompt: "x" }],
    cfg,
    async (s) => ({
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

// ── provider-agnostic model pool ────────────────────────────────────────────
// A mixed catalog: free local model, two cloud families with older/dated duplicates, one non-reasoning model.
const CATALOG: CatalogModel[] = [
  {
    provider: "cloud",
    id: "top-20250101",
    cost: { input: 5, output: 25 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] },
    identity: { class: "c", family: "top", revision: "1.0.0" },
  },
  {
    provider: "local",
    id: "qwen",
    cost: { input: 0, output: 0 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "xhigh"], requiresEffort: true },
    identity: { class: "qwen", revision: "4.0.0" },
    contextWindow: 130000,
  },
  { provider: "local", id: "/models/qwen.gguf", cost: { input: 0, output: 0 }, reasoning: true, contextWindow: 130048 },
  {
    provider: "cloud",
    id: "mid-1",
    cost: { input: 3, output: 15 },
    reasoning: true,
    identity: { class: "c", family: "mid", revision: "1.0.0" },
  },
  {
    provider: "cloud",
    id: "mid-2",
    cost: { input: 2, output: 10 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high"] },
    identity: { class: "c", family: "mid", revision: "2.0.0" },
    contextWindow: 1_000_000,
  },
  {
    provider: "cloud",
    id: "top",
    cost: { input: 5, output: 25 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] },
    identity: { class: "c", family: "top", revision: "1.0.0" },
  },
  { provider: "other", id: "plain", cost: { input: 40, output: 40 }, reasoning: false },
];
const facade = (list: readonly CatalogModel[] = CATALOG, aliases: Record<string, CatalogModel> = {}) => ({
  list: () => list,
  resolve: (s: string) => aliases[s] ?? CATALOG.find((m) => `${m.provider}/${m.id}` === s || m.id === s),
});
const key = (m?: CatalogModel) => (m ? `${m.provider}/${m.id}` : undefined);

test("pool: latest revision per family, dated snapshots dropped, ranked by price", () => {
  const pool = buildPool(CATALOG, cfgWith({}).models);
  assert.deepEqual(pool.map(key), ["local//models/qwen.gguf", "local/qwen", "cloud/mid-2", "cloud/top", "other/plain"]);
  assert.deepEqual(buildPool(CATALOG, cfgWith({ models: { exclude: ["other/*"], maxCost: 20 } }).models).map(key), [
    "local//models/qwen.gguf",
    "local/qwen",
    "cloud/mid-2",
  ]);
});
test("auto spreads default tiers across providers; complex requires reasoning", () => {
  const cfg = cfgWith({});
  const picks = cfg.tiers.map((t, i) => key(resolveTier(t, cfg, facade(), { index: i }).model));
  // simple → free local (strongest of the price tie), standard → middle, complex → top reasoning model (not the pricier non-reasoning one).
  assert.deepEqual(picks, ["local/qwen", "cloud/mid-2", "cloud/top"]);
  const capped = cfgWith({
    tiers: [
      { name: "a", model: "auto" },
      { name: "b", model: "auto", select: { maxCost: 15, prefer: "best" } },
    ],
  });
  assert.deepEqual(
    capped.tiers.map((t, i) => key(resolveTier(t, capped, facade(), { index: i }).model)),
    ["local/qwen", "cloud/mid-2"],
  );
});
test("auto: models of the same price still spread the tiers; only a model listed twice collapses", () => {
  const cfg = cfgWith({});
  const pick = (list: CatalogModel[]) =>
    cfg.tiers.map((t, i) =>
      key(
        resolveTier({ ...t, select: { ...t.select, requireReasoning: false } }, cfg, facade(list), { index: i }).model,
      ),
    );
  const free = (id: string): CatalogModel => ({ provider: "local", id, cost: { input: 0, output: 0 } });
  // Five free local models, listed out of order: ranked by the parameter count in their names.
  assert.deepEqual(pick([free("big-35b"), free("tiny-1b"), free("huge-70b"), free("small-3b"), free("mid-9b")]), [
    "local/tiny-1b",
    "local/mid-9b",
    "local/huge-70b",
  ]);
  // Three models at one (zero) price with nothing to rank them by: three different models, not one.
  const flat = pick([free("haiku"), free("sonnet"), free("opus")]);
  assert.equal(new Set(flat).size, 3, `collapsed: ${flat.join(", ")}`);
  // Same for a paid flat-rate pool.
  const paid = pick(["a", "bb", "ccc", "dddd"].map((id) => ({ provider: "sub", id, cost: { input: 3, output: 3 } })));
  assert.equal(new Set(paid).size, 3, `collapsed: ${paid.join(", ")}`);
  // A model listed twice (file path and alias) is one model: the alias is used, the other tiers are unaffected.
  const twice = pick([
    free("/models/Qwen4-35B-A3B/UD-Q4.gguf"),
    free("qwen4-35b-a3b"),
    { provider: "cloud", id: "mid", cost: { input: 2, output: 10 } },
    { provider: "cloud", id: "top", cost: { input: 5, output: 25 } },
  ]);
  assert.deepEqual(twice, ["local/qwen4-35b-a3b", "cloud/mid", "cloud/top"]);
  // Two different free models are not "the same model" just because the price matches.
  assert.deepEqual(
    pick([free("alpha-7b"), free("beta-7b"), { provider: "cloud", id: "top", cost: { input: 5, output: 25 } }])
      .slice(0, 2)
      .sort(),
    ["local/alpha-7b", "local/beta-7b"],
  );
  assert.deepEqual(
    ["qwen4-35b-a3b", "lfm2.5-350m", "gemma-3-1b", "/m/Llama-3.1-70B-Instruct", "claude-opus-5-5", "phi-4"].map(
      sizeHint,
    ),
    [35, 0.35, 1, 70, undefined, undefined],
  );
});
test("reserved names cannot become tiers, and file-supplied keys never reach Object.prototype", async () => {
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    assert.equal(isReservedName(name), true);
    assert.match(tierNameError(name, ["simple"]) ?? "", /reserved name/);
  }
  assert.equal(isReservedName("complex"), false);
  const { config, warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), {
      tiers: [
        { name: "constructor", model: "auto" },
        { name: "simple", model: "auto" },
        { name: "complex", model: "auto" },
      ],
    }) as AutorouterConfig,
  );
  assert.deepEqual(
    config.tiers.map((t) => t.name),
    ["simple", "complex"],
  );
  assert.ok(warnings.some((w) => /"constructor" is a reserved name/.test(warningText(w))));

  // Learning: a hostile state file and a tier list that somehow holds a reserved name do no harm.
  const cfg = cfgWith({ learning: { minSamples: 0 } });
  const hostile = { ...cfg, tiers: [...cfg.tiers, { ...cfg.tiers[2], name: "constructor" }] };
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
  const judge = async () => ({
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
test("explicit candidate lists fall back past unresolvable or unauthenticated models", () => {
  const cfg = cfgWith({
    tiers: [
      { name: "a", model: ["@missing", "cloud/mid-1", "cloud/top"] },
      { name: "b", model: ["@fast"] },
    ],
  });
  // mid-1 resolves but is not in the authenticated list → skipped.
  const authed = CATALOG.filter((m) => m.id !== "mid-1");
  const r = resolveTier(cfg.tiers[0], cfg, facade(authed), { index: 0 });
  assert.equal(key(r.model), "cloud/top");
  assert.deepEqual(r.tried.map(formatCandidate), ["@missing (unavailable)", "cloud/mid-1 (unavailable)", "cloud/top"]);
  assert.equal(
    key(resolveTier(cfg.tiers[1], cfg, facade(CATALOG, { "@fast": CATALOG[1] }), { index: 1 }).model),
    "local/qwen",
  );
  assert.equal(resolveTier(cfg.tiers[1], cfg, facade(), { index: 1 }).via, "unresolved");
});
test("log codes: reasons and candidates read back as what was written; an unknown reason is shown as it is", () => {
  for (const code of REASON_CODES) assert.equal(parseReason(code).code, code);
  assert.deepEqual(parseReason("uncertain:keep"), { code: "uncertain:keep", detail: "", kind: "uncertain" });
  assert.deepEqual(parseReason("unavailable:timeout"), { code: "unavailable", detail: "timeout", kind: "failed" });
  assert.deepEqual(parseReason("unresolved:@smol (context), auto (no fit)"), {
    code: "unresolved",
    detail: "@smol (context), auto (no fit)",
    kind: "failed",
  });
  assert.deepEqual(
    parseReason("setModel_failed:401: no credential"),
    { code: "setModel_failed", detail: "401: no credential", kind: "failed" },
    "the detail keeps its own colons",
  );
  // Not a code of this version: never mistaken for a failure, or for an unsure classifier.
  for (const other of ["uncertain:teleport", "classified:extra", "unavailable_soon", ""])
    assert.deepEqual(parseReason(other), { code: "unknown", detail: other, kind: "routed" });

  const candidates = [
    { spec: "auto" },
    { spec: "@smol", rejected: "context" as const },
    { spec: "local/qwen", rejected: "no image input" as const },
    { spec: "cloud/mid (preview)", rejected: "circuit open" as const },
    { spec: "cloud/mid (preview)" },
  ];
  assert.deepEqual(candidates.map(formatCandidate), [
    "auto",
    "@smol (context)",
    "local/qwen (no image input)",
    "cloud/mid (preview) (circuit open)",
    "cloud/mid (preview)",
  ]);
  for (const c of candidates) assert.deepEqual(parseCandidate(formatCandidate(c)), c);
});
test("thinking is clamped to each model's supported efforts", () => {
  const [, qwen, gguf, , mid, top, plain] = CATALOG;
  assert.equal(effectiveThinking("off", qwen), "low", "requiresEffort");
  assert.equal(effectiveThinking("high", qwen), "xhigh", "nearest, ties up");
  assert.equal(effectiveThinking("max", mid), "high");
  assert.equal(effectiveThinking("off", top), "off");
  assert.equal(effectiveThinking("high", plain), "default", "non-reasoning");
  assert.equal(effectiveThinking("medium", gguf), "medium", "no effort metadata");
});

class FakeGateway implements GatewayTransport {
  calls: Array<{ path: string; body: unknown }> = [];
  closed = false;
  /** When set, replies wait for it: a classification "in flight". */
  hold: Promise<void> | undefined;
  constructor(private readonly reply: (path: string, body: unknown) => GatewayResponse | Error) {}
  async request(path: string, body: unknown): Promise<GatewayResponse> {
    this.calls.push({ path, body });
    if (this.hold) await this.hold;
    const r = this.reply(path, body);
    if (r instanceof Error) throw r;
    return r;
  }
  close(): void {
    this.closed = true;
  }
}
// ── extension integration (mock host) ───────────────────────────────────────
function mockHost(classifierChoice: () => string | Error) {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers: Record<string, Handler> = {};
  const commands: Record<string, { handler: Function }> = {};
  type FakeModel = CatalogModel;
  const models = facade();
  const host = {
    current: { provider: "p", id: "start" } as FakeModel,
    thinking: "medium",
    setModelCalls: [] as FakeModel[],
    entries: [] as unknown[],
    notifications: [] as string[],
    logs: [] as string[],
    status: "",
    messages: [] as unknown[],
  };
  const pi = {
    on: (ev: string, h: Handler) => (handlers[ev] = h),
    registerCommand: (n: string, def: { handler: Function }) => (commands[n] = def),
    setLabel: () => {},
    setModel: async (m: FakeModel) => {
      host.setModelCalls.push(m);
      host.current = m;
      return true;
    },
    getThinkingLevel: () => host.thinking,
    setThinkingLevel: (l: string) => (host.thinking = l),
    appendEntry: (_t: string, d: unknown) => host.entries.push(d),
    sendMessage: (m: unknown) => host.messages.push(m),
    logger: { warn: (m: string) => host.logs.push(`warn ${m}`), error: (m: string) => host.logs.push(`error ${m}`) },
  };
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 1200 }),
    agent: { kind: "main", name: "main" },
    models: { current: () => host.current, resolve: models.resolve, list: models.list },
    sessionManager: { getBranch: () => [], getSessionId: () => "sess-1" },
    ui: {
      notify: (m: string) => host.notifications.push(m),
      setStatus: (_k: string, t: string) => (host.status = t),
      theme: { fg: (_t: string, s: string) => s },
    },
  };
  const gateway = new FakeGateway(() => {
    const c = classifierChoice();
    if (c instanceof Error) return { status: 502, body: {} };
    const probs = Object.fromEntries(TIERS.map((t) => [t, t === c ? 0.9 : 0.05]));
    return {
      status: 200,
      body: { model: "jev", answers: { tier: { type: "choice", choice: c, confidence: 0.9, probabilities: probs } } },
    };
  });
  // Test doubles implement only the host members the router touches.
  return {
    handlers,
    commands,
    host,
    ctx: ctx as unknown as ExtensionContext,
    pi: pi as unknown as ExtensionAPI,
    gateway,
  };
}

test("integration: input routes to tier model + thinking; dedupes before_agent_start; logs decision", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  let choice = "complex";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const d = await router.route("why does the scheduler deadlock under load?", m.ctx, "input:interactive");
  assert.equal(d?.action, "switch");
  assert.equal(
    d?.contextTokens,
    1200 + Math.ceil("why does the scheduler deadlock under load?".length / 4),
    "live usage + prompt estimate logged",
  );
  assert.equal(key(m.host.current), "cloud/top");
  assert.equal(m.host.thinking, "high");
  assert.match(m.host.status, /complex/);
  assert.equal(
    await router.route("why does the scheduler deadlock under load?", m.ctx, "before_agent_start"),
    undefined,
    "deduped",
  );
  assert.equal(await router.route("/model", m.ctx, "input"), undefined, "slash command skipped");

  // Clean turn end → small positive reward; manual override before next prompt → penalty.
  router.onAgentEnd();
  m.host.current = { provider: "p", id: "manual" };
  choice = "simple";
  const d2 = await router.route("rename foo to bar", m.ctx, "input");
  assert.equal(key(m.host.current), "local/qwen");
  assert.equal(m.host.thinking, "low", "off clamped to the local model's lowest effort");
  const log = fs
    .readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const outcomes = log.filter((r) => r.kind === "outcome");
  assert.deepEqual(
    outcomes.map((o) => [o.tier, o.reward, o.source]),
    [
      ["complex", 0.1, "turn_ok"],
      ["complex", -0.5, "override"],
    ],
  );
  assert.equal(log.filter((r) => r.kind === "decision").length, 2);
  assert.equal(log[0].excerpt, undefined, "no prompt text logged by default");
  assert.equal(m.host.entries.length, 2);

  const fb = router.feedback(false, "too weak");
  assert.match(plainRows(fb), /−1 for simple/);
  assert.equal(d2?.selectedTier, "simple");
});
test("integration: classifier failure keeps the current model; factory wires handlers + command", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => new Error("down"));
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const d = await router.route("implement retries", m.ctx, "input");
  assert.equal(d?.action, "keep");
  assert.match(d.reason, /^unavailable:http/);
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(m.host.notifications.length, 1);

  registerAutorouter(m.pi);
  for (const ev of [
    "session_start",
    "input",
    "before_agent_start",
    "before_subagent_spawn",
    "auto_retry_start",
    "agent_end",
  ])
    assert.ok(m.handlers[ev], `handler ${ev}`);
  assert.ok(m.commands.router);
  await m.commands.router.handler("help", m.ctx);
  assert.match(JSON.stringify(m.host.messages.at(-1)), /backtest/);
  await m.commands.router.handler("models", m.ctx);
  assert.match(JSON.stringify(m.host.messages.at(-1)), /cloud\/top[^"]*◈ complex/);
  await m.commands.router.handler("config set routing.minConfidence 0.6", m.ctx);
  assert.equal(JSON.parse(fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8")).routing.minConfidence, 0.6);
});
const otherSession = (m: ReturnType<typeof mockHost>, id = "sess-2") =>
  ({
    ...(m.ctx as object),
    sessionManager: { getBranch: () => [], getSessionId: () => id },
  }) as unknown as ExtensionContext;

test("session switch while a classification is in flight: the old session's answer is dropped", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const logPath = path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl");
  const before = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const release = Promise.withResolvers<void>();
  m.gateway.hold = release.promise;
  const inFlight = router.route("design the sharding scheme for the orders table", m.ctx, "input");
  await flush();
  assert.equal(m.gateway.calls.length, 1, "the judge is being asked");
  router.syncSession(otherSession(m)); // /new, resume or session switch
  release.resolve();
  assert.equal(await inFlight, undefined, "no decision for a session that is gone");
  assert.equal(m.host.setModelCalls.length, 0, "the new session's model was not switched");
  assert.equal(key(m.host.current), "p/start");
  assert.equal(router.statusView(otherSession(m)).last, undefined, "no stale last decision");
  assert.equal(plainRows(router.feedback(false)).includes("recorded"), false, "nothing of the old session to rate");
  assert.equal(fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "", before, "nothing logged");
  // and the next prompt of the new session routes normally
  m.gateway.hold = undefined;
  const d = await router.route("design the replication scheme for the orders table", otherSession(m), "input");
  assert.equal(d?.action, "switch");
  assert.equal(d?.sessionId, "sess-2");
});
test("per-session switches reset with the session; /router bad only rates this session's decisions", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  fs.rmSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), { force: true });
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const d1 = await router.route("design the sharding scheme for the orders table", m.ctx, "input");
  assert.ok(d1);
  await router.command("off", m.ctx);
  await router.command("dryrun on", m.ctx);
  assert.deepEqual([router.active, router.dry], [false, true]);
  const s2 = otherSession(m);
  router.syncSession(s2);
  assert.deepEqual([router.active, router.dry], [true, false], "/new starts from the configuration again");
  // the log still holds session 1's decision, but it is not session 2's to rate
  const rated = plainRows(router.feedback(false));
  assert.match(rated, /no routing decision to rate yet/);
  assert.equal(router.learning.tiers.get("complex")?.n ?? 0, 0, "no penalty was recorded against session 1's decision");
  const d2 = await router.route("design the replication scheme for the orders table", s2, "input");
  assert.match(plainRows(router.feedback(false)), new RegExp(`decision ${d2?.id}`));
  // config-level dry run is not touched by a session change
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ routing: { dryRun: true } }));
  router.reload();
  router.syncSession(otherSession(m, "sess-3"));
  assert.equal(router.dry, true);
});
test("skipped steers match whole lines and expire: a short steer does not swallow later prompts", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const route = (text: string) => router.route(text, m.ctx, "before_agent_start");
  router.syncSession(m.ctx); // as the input handler does before it marks a steer
  router.markSkipped("ok");
  assert.ok(
    await route("why does the token refresh deadlock under load?"),
    "'token' contains 'ok' but is not the line 'ok'",
  );
  assert.equal(
    await route("first note\r\n  OK  \r\nsecond note"),
    undefined,
    "the steer as one of the lines of a joined batch is consumed",
  );
  assert.ok(await route("another real prompt about the scheduler"), "consumed once");
  // multi-line steer: all its lines, in order
  router.markSkipped("step one\nstep two");
  assert.ok(await route("step two\nstep one"), "same lines in another order is a different message");
  assert.equal(await route("preface\n\nstep one\nstep two"), undefined);
  // entries expire
  router.markSkipped("remember to rerun the benchmarks", Date.now() - 11 * 60_000);
  assert.ok(await route("remember to rerun the benchmarks"), "a steer older than ten minutes is forgotten");
  router.markSkipped("");
  router.markSkipped("   \n ");
  assert.ok(await route("a prompt after empty steers"));
});

test("subagent mapping resolves tier names and role aliases", () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({
      routing: { routeSubagents: { enabled: true, byAgentName: { explore: "simple" }, byRole: { task: "x/y" } } },
    }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  assert.equal(router.subagentModel({ agent: "explore" }, m.ctx)?.model, "local/qwen");
  assert.equal(router.subagentModel({ modelRole: "task" }, m.ctx)?.model, "x/y");
  assert.equal(router.subagentModel({ agent: "other" }, m.ctx), undefined);
});
test("before_subagent_spawn: the event omp emits (agent is the definition name) reaches byAgentName", () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ routing: { routeSubagents: { enabled: true, byAgentName: { explore: "simple" } } } }),
  );
  const m = mockHost(() => "simple");
  registerAutorouter(m.pi, { gateway: m.gateway });
  // The event as omp's structured-subagent dispatch builds it.
  const emitSpawn = (agent: string) =>
    m.handlers.before_subagent_spawn(
      { type: "before_subagent_spawn", agent, invocationKind: "task", patterns: [] },
      m.ctx,
    );
  assert.partialDeepStrictEqual(emitSpawn("explore"), { model: "local/qwen" });
  assert.equal(emitSpawn("other"), undefined);
});

// ── omp judge models through `omp auth-gateway stdio` ───────────────────────
const judgeReply = (choice: string, extra: Record<string, unknown> = {}): GatewayResponse => ({
  status: 200,
  body: {
    model: "jev-1.14.0",
    answers: { tier: { type: "choice", choice, confidence: 0.7, ...extra } },
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
test("the classifier sends the System One body through omp's gateway with the configured selectors", async () => {
  const gw = new FakeGateway(() =>
    judgeReply("complex", { probabilities: { simple: 0.1, standard: 0.2, complex: 0.7 } }),
  );
  const c = new SystemOneClient({ gateway: gw, now: Date.now });
  const state = buildState({ prompt: "audit the auth boundary", historyMessages: 0, stateChars: 900 });
  const r = await c.classify(state, cfgWith({ evaluator: { omp: { model: ["@judge", "typesafe/jev-latest"] } } }));
  assert.equal(r.source, "omp");
  assert.equal(r.model, "jev-1.14.0");
  assert.deepEqual(r.probabilities, { simple: 0.1, standard: 0.2, complex: 0.7 });
  assert.equal(gw.calls[0].path, "/v1/systemone");
  const body = gw.calls[0].body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["model", "questions", "state"]);
  assert.equal(body.model, "@judge,typesafe/jev-latest", "omp --model selector syntax: comma fallbacks");
  // Jev-style choice+confidence without a distribution is accepted.
  const bare = new SystemOneClient({ gateway: new FakeGateway(() => judgeReply("simple")), now: Date.now });
  assert.equal((await bare.classify(state, cfgWith({}))).probabilities, null);
});
test("omp judge failures: no credential/judge/gateway back off as config/unavailable; bad answers are http errors", async () => {
  const state = buildState({ prompt: "rename a variable", historyMessages: 0, stateChars: 900 });
  for (const [reply, code] of [
    [{ status: 401, body: { error: { message: "No credential available for provider typesafe" } } }, "config"],
    [{ status: 404, body: { error: { message: 'No available model matches "@judge"' } } }, "config"],
    [new GatewayUnavailableError("omp auth-gateway exited (1)"), "unavailable"],
    [{ status: 502, body: {} }, "http"],
  ] as const) {
    const c = new SystemOneClient({ gateway: new FakeGateway(() => reply), now: Date.now });
    await assert.rejects(
      c.classify(state, cfgWith({})),
      (e: unknown) => e instanceof ClassifierError && e.code === code,
      code,
    );
  }
  const strict = new SystemOneClient({
    gateway: new FakeGateway(() => ({ status: 401, body: { error: { message: "No credential" } } })),
    now: Date.now,
  });
  await assert.rejects(
    strict.classify(state, cfgWith({})),
    (e: unknown) => e instanceof ClassifierError && /No credential/.test(e.message),
  );
  await assert.rejects(
    new SystemOneClient({ now: Date.now }).classify(state, cfgWith({})),
    (e: unknown) => e instanceof ClassifierError && e.code === "unavailable",
    "no transport",
  );
  const list = new SystemOneClient({
    gateway: new FakeGateway(() => ({
      status: 200,
      body: { data: [{ id: "typesafe/jev-1.14.0", kind: "judge", api: "typesafe" }, { id: "anthropic/x" }] },
    })),
    now: Date.now,
  });
  assert.deepEqual(await list.listJudges(), [{ id: "typesafe/jev-1.14.0", api: "typesafe" }]);
});
test("classification is cached and coalesced", async () => {
  const gw = new FakeGateway(() => judgeReply("standard"));
  const c = new SystemOneClient({ gateway: gw, now: Date.now });
  const state = buildState({ prompt: "add a test", historyMessages: 0, stateChars: 900 });
  const [a, b] = await Promise.all([c.classify(state, cfgWith({})), c.classify(state, cfgWith({}))]);
  assert.equal(a.choice, b.choice);
  assert.equal((await c.classify(state, cfgWith({}))).cached, true);
  assert.equal(gw.calls.length, 1);
});
test("StdioGateway speaks the JSON-lines protocol, multiplexes ids, restarts after exit", async () => {
  const script = path.join(tmp, "fake-gateway.ts");
  fs.writeFileSync(
    script,
    `import { createInterface } from "node:readline";
console.log(JSON.stringify({ ready: true, version: "test" }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const r = JSON.parse(l);
  if (r.body?.model === "die") process.exit(3);
  const delay = r.body?.model === "slow" ? 50 : 0;
  setTimeout(() => console.log(JSON.stringify({ id: r.id, status: 200, body: { echo: r.body?.model ?? r.method, pid: process.pid } })), delay);
});`,
  );
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, script]);
  try {
    const [slow, fast] = await Promise.all([
      gw.request("/v1/systemone", { model: "slow" }, { timeoutMs: 5000 }),
      gw.request("/v1/systemone", { model: "fast" }, { timeoutMs: 5000 }),
    ]);
    assert.deepEqual([(slow.body as { echo: string }).echo, (fast.body as { echo: string }).echo], ["slow", "fast"]);
    assert.equal(
      ((await gw.request("/v1/models", undefined, { timeoutMs: 5000 })).body as { echo: string }).echo,
      "GET",
    );
    const firstPid = (fast.body as { pid: number }).pid;
    await assert.rejects(
      gw.request("/v1/systemone", { model: "die" }, { timeoutMs: 5000 }),
      (e: unknown) => e instanceof GatewayUnavailableError,
    );
    const again = await gw.request("/v1/systemone", { model: "fast" }, { timeoutMs: 5000 });
    assert.notEqual((again.body as { pid: number }).pid, firstPid, "respawned");
    await assert.rejects(gw.request("/v1/systemone", { model: "slow" }, { timeoutMs: 5 }), "per-request timeout");
  } finally {
    gw.close();
  }
  await assert.rejects(
    new StdioGateway(["/nonexistent/omp", "auth-gateway", "stdio"]).request("/v1/models", undefined, {
      timeoutMs: 2000,
    }),
    (e: unknown) => e instanceof GatewayUnavailableError,
  );
});

test("omp without a usable judge is backed off and its gateway released until reload or expiry", async () => {
  let now = 1_000_000;
  const state = buildState({ prompt: "rename a variable", historyMessages: 0, stateChars: 900 });
  const gw = new FakeGateway(() => ({
    status: 401,
    body: { error: { message: "No credential available for provider typesafe" } },
  }));
  const c = new SystemOneClient({ gateway: gw, now: () => now });
  const cfg = cfgWith({ evaluator: { cache: { ttlMs: 0 } } });
  await assert.rejects(c.classify(state, cfg), /No credential/);
  assert.equal(gw.closed, true, "gateway child released");
  await assert.rejects(c.classify(state, cfg), /retry in \d+s or \/router reload/);
  assert.equal(gw.calls.length, 1, "not asked again while backed off");
  now += JUDGE_BACKOFF_MS + 1;
  await assert.rejects(c.classify(state, cfg));
  assert.equal(gw.calls.length, 2, "retried after the backoff");
  c.clearCache();
  await assert.rejects(c.classify(state, cfg));
  assert.equal(gw.calls.length, 3, "reload retries immediately");
  assert.equal(c.judgeAnswered, false);
});
/** A fake `omp auth-gateway stdio`: echoes requests, with behaviours selected by `body.model`. */
function fakeGatewayScript(name: string): string {
  const script = path.join(tmp, name);
  fs.writeFileSync(
    script,
    `import { createInterface } from "node:readline/promises";
console.log(JSON.stringify({ ready: true }));
// SIGTERM is slow: the old child outlives close() by 300 ms, as a gateway finishing in-flight work would.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const r = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const model = r.body?.model;
    if (model === "huge") { process.stdout.write("x".repeat(${MAX_LINE_BYTES} + 1000) + "\\n"); continue; }
    const delay = model === "slow600" ? 600 : 0;
    setTimeout(() => process.stdout.write(JSON.stringify({ id: r.id, status: 200, body: { echo: model, pid: process.pid } }) + "\\n"), delay);
  }
});
void createInterface;
`,
  );
  return script;
}

test("StdioGateway: a restart is not failed by the previous child's late exit", async () => {
  const gw = new StdioGateway([
    "/usr/bin/env",
    "BUN_BE_BUN=1",
    process.execPath,
    fakeGatewayScript("restart-gateway.ts"),
  ]);
  const first = (await gw.request("/v1/systemone", { model: "a" }, { timeoutMs: 5000 })).body as { pid: number };
  gw.close(); // child 1 now takes 300 ms to die
  const started = Date.now();
  const second = (await gw.request("/v1/systemone", { model: "slow600" }, { timeoutMs: 5000 })).body as {
    pid: number;
    echo: string;
  };
  assert.ok(Date.now() - started >= 550, "the request really was still in flight when the old child exited");
  assert.equal(second.echo, "slow600");
  assert.notEqual(second.pid, first.pid);
  gw.close();
});
test("StdioGateway: one JSON document per line, whatever the text holds; oversized lines drop the child", async () => {
  // U+2028/U+2029 are legal inside JSON strings but split lines in readline-style readers.
  const encoded = encodeLine({ id: 1, body: { model: "a\u2028b\u2029c\r\nd" } });
  assert.equal(encoded.split("\n").length, 2, "exactly one newline, at the end");
  assert.ok(!/[\u2028\u2029]/.test(encoded));
  assert.equal(JSON.parse(encoded).body.model, "a\u2028b\u2029c\r\nd");
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, fakeGatewayScript("line-gateway.ts")]);
  const out = (await gw.request("/v1/systemone", { model: "a\u2028b\u2029c" }, { timeoutMs: 5000 })).body as {
    echo: string;
  };
  assert.equal(out.echo, "a\u2028b\u2029c", "a prompt containing U+2028 round-trips (the reply is read by \\n only)");
  await assert.rejects(
    gw.request("/v1/systemone", { model: "huge" }, { timeoutMs: 8000 }),
    (e: unknown) => e instanceof GatewayUnavailableError && /oversized line/.test(e.message),
  );
  const after = (await gw.request("/v1/systemone", { model: "again" }, { timeoutMs: 5000 })).body as { echo: string };
  assert.equal(after.echo, "again", "a fresh child serves the next request");
  gw.close();
});
test("text from the judge is cleaned before it is shown or logged; listing judges does not leave the gateway running", async () => {
  assert.equal(cleanText("jev\x1b[31m-1\x1b]0;title\x07\r\nX\u202eY\u2028Z"), "jev [31m-1 ]0;title X Y Z");
  assert.equal(cleanText("a".repeat(500), 20), `${"a".repeat(19)}…`);
  assert.equal(cleanText(undefined), "");
  const cfg = cfgWith({});
  const evil = new FakeGateway((p) =>
    p === "/v1/models"
      ? {
          status: 200,
          body: {
            data: [
              { id: "typesafe/jev\x1b[2J-1", kind: "judge", api: "type\nsafe" },
              { id: "x/chat", kind: "chat" },
            ],
          },
        }
      : { status: 500, body: { error: { message: `bad\x1b[31m thing\n${"!".repeat(1000)}` } } },
  );
  const client = new SystemOneClient({ gateway: evil, now: Date.now });
  const rejected = await client
    .classify(buildState({ prompt: "hello there", historyMessages: 0, stateChars: 4000 }), cfg, { noCache: true })
    .catch((e: Error) => e);
  assert.ok(rejected instanceof ClassifierError);
  assert.ok(!/[\x00-\x1f\x7f]/.test(rejected.message), JSON.stringify(rejected.message));
  assert.ok(rejected.message.length < 400, `${rejected.message.length} chars`);
  assert.deepEqual(await client.listJudges(), [{ id: "typesafe/jev [2J-1", api: "type safe" }]);
  assert.equal(evil.closed, true, "the gateway only ever listed judges: it is released again");
  const ok = new FakeGateway((p) =>
    p === "/v1/models"
      ? { status: 200, body: { data: [] } }
      : {
          status: 200,
          body: { model: "jev\x1b[1m", answers: { tier: { type: "choice", choice: "simple", confidence: 0.9 } } },
        },
  );
  const used = new SystemOneClient({ gateway: ok, now: Date.now });
  const c = await used.classify(buildState({ prompt: "hello there", historyMessages: 0, stateChars: 4000 }), cfg, {
    noCache: true,
  });
  assert.equal(c.model, "jev [1m", "the judge's model name is cleaned");
  await used.listJudges();
  assert.equal(ok.closed, false, "a gateway that is classifying stays up");
});
test("evaluator.omp.timeoutMs has a floor: 0 does not mean no deadline", () => {
  const { config, warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), { evaluator: { omp: { timeoutMs: 0 } } }) as AutorouterConfig,
  );
  assert.equal(config.evaluator.omp.timeoutMs, 250);
  assert.ok(
    warnings.some((w) => /timeoutMs: 0 out of range \[250, 25000\], clamped to 250/.test(warningText(w))),
    warnings.map(warningText).join("|"),
  );
});

test("StdioGateway: startup counts against the request deadline", async () => {
  const script = path.join(tmp, "mute-gateway.ts");
  fs.writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, script]);
  const t = Date.now();
  await assert.rejects(
    gw.request("/v1/systemone", { model: "x" }, { timeoutMs: 300 }),
    (e: unknown) => e instanceof GatewayUnavailableError && /not ready within 300ms/.test(e.message),
  );
  assert.ok(Date.now() - t < 2000, "did not wait for the host budget");
  gw.close();
});

test("status chip: tier colors follow the thinking ladder, confidence meter, uncertain and ascii fallbacks", () => {
  const tag = { fg: (t: string, s: string) => `<${t}>${s}</>` };
  const d = (
    tier: string,
    rank: number,
    confidence: number | null,
    extra: Partial<{ uncertain: boolean; cached: boolean }> = {},
  ) =>
    renderChip(
      { kind: "decision", tier, rank, tierCount: 3, confidence, uncertain: false, cached: false, ...extra },
      tag,
    );
  assert.equal(d("simple", 0, 1), "<thinkingLow>◈</> <thinkingLow>simple</> <thinkingLow>▰▰▰▰</>");
  assert.equal(d("standard", 1, 0.5), "<thinkingHigh>◈</> <thinkingHigh>standard</> <thinkingHigh>▰▰</><dim>▱▱</>");
  assert.equal(d("complex", 2, 0.98), "<thinkingXhigh>◈</> <thinkingXhigh>complex</> <thinkingXhigh>▰▰▰▰</>");
  assert.equal(
    d("standard", 1, 0.4, { uncertain: true, cached: true }),
    "<warning>◈</> <warning>standard?</> <warning>▰▰</><dim>▱▱</><dim> ↺</>",
  );
  assert.equal(d("simple", 0, null), "<thinkingLow>◈</> <thinkingLow>simple</>", "Jev without confidence: no meter");
  assert.equal(renderChip({ kind: "unavailable" }, tag), "<error>◈</> <muted>router offline</>");
  assert.equal(
    renderChip(
      { kind: "decision", tier: "complex", rank: 2, tierCount: 3, confidence: 0.5, uncertain: false, cached: false },
      { ...tag, symbols: { preset: "ascii" } },
    ),
    "<thinkingXhigh>></> <thinkingXhigh>complex</> <thinkingXhigh>##</><dim>..</>",
  );
});

test("status view: sections, tier colors, learning highlights, truncation, plain fallback", () => {
  const view: StatusView = {
    state: "on",
    evaluator: { selectors: ["@judge"], timeoutMs: 4000, answeredBy: "jev-1.14.0" },
    current: { model: "local/qwen4-35b-a3b", thinking: "low" },
    tiers: [
      {
        name: "simple",
        rank: 0,
        candidates: ["auto"],
        model: "local/qwen4-35b-a3b",
        thinking: "low",
        price: 0,
        bias: 0,
        gate: 0,
        n: 2,
        positive: 2,
        negative: 0,
      },
      {
        name: "standard",
        rank: 1,
        candidates: ["auto"],
        model: "anthropic/claude-sonnet-5-5",
        thinking: "low",
        price: 12,
        bias: -0.3,
        gate: 0.1,
        n: 9,
        positive: 5,
        negative: 4,
      },
      {
        name: "complex",
        rank: 2,
        candidates: ["@x", "auto"],
        thinking: "high",
        bias: 0,
        gate: 0,
        n: 0,
        positive: 0,
        negative: 0,
      },
    ],
    routing: {
      minConfidence: 0.5,
      onUncertain: "default",
      onUnavailable: "keep",
      defaultTier: "standard",
      dryRun: false,
    },
    breaker: [],
    learning: { enabled: true, minSamples: 5, judgeScoring: false },
    last: {
      tier: "simple",
      classified: "simple",
      confidence: 0.98,
      action: "switch",
      target: "local/qwen4-35b-a3b",
      reason: "classified",
      latencyMs: 543,
    },
    paths: { config: "/c.json", state: "/s" },
    warnings: ["models.maxCost: clamped"],
  };
  const tag = { fg: (t: string, s: string) => `<${t}>${s}</>` };
  const colored = renderStatusRows(view, tag, 100).join("\n");
  for (const section of ["Evaluator", "Session", "Tiers", "Policy", "Last decision", "Files", "Config warnings"])
    assert.match(colored, new RegExp(`── ${section} `));
  assert.match(colored, /<thinkingLow>simple\s*<\/>/);
  assert.match(colored, /<thinkingXhigh>complex\s*<\/>/);
  assert.match(colored, /<error>UNRESOLVED\s*<\/>/, "unresolved tier");
  assert.match(colored, /<success>\s*free\s*<\/>/);
  assert.match(
    colored,
    /<warning>−0\.30<\/>.*<warning>0\.10<\/>.*<warning> \(4↓\)<\/>/,
    "negative bias, raised gate, negatives flagged",
  );
  assert.match(colored, /<success>●<\/><success> on<\/>/);
  const strip = (x: string) => x.replace(/<\/?[a-zA-Z]*>/g, "");
  for (const w of [60, 24])
    for (const row of renderStatusRows(view, tag, w)) assert.ok(cellW(row) <= w, `row too wide at ${w}: ${strip(row)}`);
  const plain = renderStatusPlain(view);
  assert.ok(!/<|\u001b/.test(plain) && plain.includes("◈ autorouter  ● on"));
  assert.match(
    renderStatusPlain({ ...view, state: "off-config", last: undefined, warnings: [] }),
    /disabled in config/,
  );
});
test("reports never exceed the terminal width, even at 20 columns", () => {
  const tag = { fg: (t: string, s: string) => `<${t}>${s}</>` };
  const strip = (x: string) => x.replace(/<\/?[a-zA-Z]*>/g, "");
  const rows = [
    ...helpRows(),
    ...logRows(
      [
        {
          ts: 0,
          id: "a",
          tier: "simple",
          tierRank: 0,
          classified: "simple",
          confidence: 0.9,
          action: "switch",
          target: "local/qwen4-35b-a3b",
          reason: "classified",
          latencyMs: 5,
          reward: 1,
        },
      ],
      3,
      "/very/long/path/decisions.jsonl",
    ),
    ...modelsRows({
      pool: [
        {
          key: "provider/some-very-long-model-name",
          price: 12,
          efforts: "low/high",
          tiers: [{ name: "complex", rank: 2 }],
        },
      ],
      totalAvailable: 1,
      filters: { include: [], exclude: [], maxCost: 0, latestOnly: true },
      tiers: [],
    }),
    ...modelsRows({
      pool: [{ key: "日本語プロバイダ/モデル🔍", price: 1, efforts: "低/高", tiers: [{ name: "complex", rank: 2 }] }],
      totalAvailable: 1,
      filters: { include: ["日本*"], exclude: [], maxCost: 0, latestOnly: true },
      tiers: [],
    }),
    ...logRows(
      [
        {
          ts: 0,
          id: "日本",
          tier: "simple",
          tierRank: 0,
          classified: null,
          confidence: null,
          action: "keep",
          target: "x/日本語",
          reason: "unavailable:timeout",
          latencyMs: 1,
        },
      ],
      3,
      "/路径/decisions.jsonl",
    ),
  ];
  for (const w of [20, 40])
    for (const r of renderRows(rows, tag, w)) assert.ok(cellW(r) <= w, `row too wide at ${w}: ${strip(r)}`);
});
test("config UI: keys edit tiers, pool and policy through the host and stay within width", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const cfg = deepMerge(structuredClone(DEFAULT_CONFIG), {}) as AutorouterConfig;
  const changes: ConfigChange[] = [];
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  let closed = false;
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade,
      currentKey: () => "local/qwen",
      judges: async () => [{ id: "typesafe/jev-1", api: "typesafe" }],
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => {
        changes.push(c);
        return SAVED;
      },
    },
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: 100, rows: 40 }),
      requestRender: () => {},
      close: () => {
        closed = true;
      },
    },
  );
  const press = (...keys: string[]) => keys.forEach((k) => ui.handleInput(k));
  assert.equal(parseKey("\x1b[B").name, "down");
  assert.equal(parseKey("x").char, "x");
  // tier 0, right pane, Thinking row (2nd), → cycles the level
  press("\r", "\x1b[B", "\x1b[B", "\x1b[C");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { thinking: "minimal" } });
  // Model row: Enter opens the picker; type to filter; Enter pins the highlighted model
  press("\x1b[A", "\x1b[A", "\r", ..."local/q", "\r");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["local/qwen"] } });
  // Tab in the picker appends a fallback; Backspace on the Model row resets to the default chain
  press("\r", ..."local/q", "\t");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["auto", "local/qwen"] } });
  press("\x1b", "\x7f");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["auto"] } });
  for (const w of [30, 64, 100])
    for (const line of ui.render(w)) assert.ok(cellW(line) <= w, `ui row too wide at ${w}`);
  // Esc returns to the section list; the Policy group steps minConfidence
  press("\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r", "\x1b[C");
  assert.deepEqual(changes.at(-1), { kind: "set", path: "routing.minConfidence", value: 0.55 });
  press("\x1b", "\x1b");
  assert.ok(closed);
});
test("config UI: a tier that resolves to nothing says what became of each candidate", () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tiers[0].model = ["ghost/model", "@missing"];
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => ({ list: () => CATALOG, resolve: () => undefined }),
      currentKey: () => "local/qwen",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: () => SAVED,
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  ui.handleInput("\r");
  assert.match(
    ui.render(100).join("\n"),
    /resolves to nothing\s+ghost\/model \(unavailable\), @missing \(unavailable\)/,
  );
});
// A deterministic generator so any failing key sequence reproduces from its seed.
function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}
const ALL_KEYS = [
  "\x1b[A",
  "\x1b[B",
  "\x1b[C",
  "\x1b[D",
  "\x1bOA",
  "\x1b[1;5C",
  "\r",
  "\x1b",
  "\t",
  "\x1b[Z",
  "\x7f",
  "\x1b[3~",
  "\x1b[5~",
  "\x1b[6~",
  "\x1b[H",
  "\x1b[F",
  " ",
  "q",
  "a",
  "/",
  "\x1b[200~",
  "\x1b[?9999z",
  "\x00",
  "\x15",
  "\x1a",
  "u",
  "\x1b[122;5u",
  "y",
  "n",
  "1",
  "日",
  "🔍",
  "\x1b[200~paste\ntext\x1b[201~",
  "\x1bb",
  "\x1b[113;3u",
];

test("config navigation: tokenizer splits chunks; keys parse; modified arrows are arrows", () => {
  assert.deepEqual(tokenize("ab\x1b[B\r\x1b"), ["a", "b", "\x1b[B", "\r", "\x1b"]);
  assert.equal(parseKey("\x1b[1;5A").name, "up");
  assert.equal(parseKey("\x1bOD").name, "left");
  assert.equal(parseKey("x").char, "x");
  assert.equal(parseKey("\x1b[?9999z").name, "other");
});
test("config navigation: kitty-protocol and modifyOtherKeys encodings parse like the plain keys", () => {
  const cases: Array<[string, string, string?]> = [
    ["\x1b[27u", "esc"],
    ["\x1b[27;1u", "esc"],
    ["\x1b[27;1:1u", "esc"],
    ["\x1b[27;1:2u", "esc"],
    ["\x1b[27;1:3u", "other"],
    ["\x1b[27;1;27~", "esc"],
    ["\x1b[13u", "enter"],
    ["\x1b[57414u", "enter"],
    ["\x1b[9u", "tab"],
    ["\x1b[9;2u", "backtab"],
    ["\x1b[127u", "backspace"],
    ["\x1b[99;5u", "ctrl-c"],
    ["\x1b[117;5u", "ctrl-u"],
    ["\x1b[113u", "char", "q"],
    ["\x1b[97;2u", "char", "A"],
    ["\x1b[32u", "char", " "],
    ["\x1b[1;1A", "up"],
    ["\x1b[1;1:1B", "down"],
    ["\x1b[1;1:3B", "other"],
    ["\x1b[1;5D", "left"],
    ["\x1b[3;1~", "delete"],
    ["\x1b[5;1:1~", "pageup"],
    ["\x1b[57358u", "other"],
  ];
  for (const [seq, name, char] of cases) {
    const k = parseKey(seq);
    assert.equal(k.name, name, `${JSON.stringify(seq)} → ${k.name}`);
    if (char) assert.equal(k.char, char);
  }
  assert.deepEqual(tokenize("\x1b[27;1:1u\x1b[27;1:3u"), ["\x1b[27;1:1u", "\x1b[27;1:3u"]);
});
test("config UI: Esc backs out level by level, in every keyboard encoding", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const cfg = deepMerge(structuredClone(DEFAULT_CONFIG), {}) as AutorouterConfig;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  const encodings: Record<string, { esc: string; enter: string }> = {
    legacy: { esc: "\x1b", enter: "\r" },
    kitty: { esc: "\x1b[27u", enter: "\x1b[13u" },
    kittyEvents: { esc: "\x1b[27;1:1u\x1b[27;1:3u", enter: "\x1b[13;1:1u\x1b[13;1:3u" },
    modifyOtherKeys: { esc: "\x1b[27;1;27~", enter: "\x1b[27;1;13~" },
  };
  for (const [name, k] of Object.entries(encodings)) {
    let closed = false;
    const ui = new ConfigUi(
      {
        cfg: () => cfg,
        catalog: () => CATALOG,
        facade: () => facade,
        currentKey: () => "local/qwen",
        judges: () => Promise.resolve([]),
        judgeStatus: () => ({}),
        undo: () => undefined,
        undoDepth: () => 0,
        apply: () => SAVED,
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows: 30 }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const crumb = () => ui.render(100)[0];
    assert.match(crumb(), /Router models/, name);
    ui.handleInput(k.enter); // sections → items
    assert.match(crumb(), /Router › simple/, name);
    ui.handleInput(k.enter); // Model → picker
    assert.match(crumb(), /simple › Model/, name);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router › simple/, `${name}: Esc leaves the picker`);
    ui.handleInput("\x1b[B" + k.enter); // Criteria → editor
    assert.match(crumb(), /simple › Criteria/, name);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router › simple/, `${name}: Esc leaves the editor`);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router models/, `${name}: Esc leaves the settings`);
    assert.equal(closed, false, name);
    ui.handleInput(k.esc);
    assert.equal(closed, true, `${name}: Esc closes the section list`);
  }
});

function stubEnv(sections: number, itemCounts: number[], specCount: (q: string) => number, canUndo = true): Env {
  return {
    canUndo: () => canUndo,
    sections: () => sections,
    items: (nav) =>
      Array.from({ length: itemCounts[nav.section % itemCounts.length] }, (_, i) =>
        i % 4 === 0
          ? { enter: { type: "openPicker" as const } }
          : i % 4 === 3
            ? { enter: { type: "openEditor" as const, text: "hello", purpose: "criteria" as const } }
            : i % 4 === 2
              ? { enter: { type: "openConfirm" as const } }
              : i % 4 === 1
                ? { adjust: () => ({ type: "change" as const, change: { kind: "unset" as const, path: "x" } }) }
                : {},
      ),
    pickerSpecs: (nav) => Array.from({ length: specCount(nav.picker.query) }, (_, i) => `p/m${i}`),
    chain: () => ["auto"],
    tierIndex: (nav) => (nav.section < 3 ? nav.section : undefined),
    checkText: (_p, text) => (text === "taken" ? "exists" : undefined),
  };
}

test("config navigation: from any reachable state, at most three Esc presses close the editor", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const rnd = lcg(seed);
    const env = stubEnv(1 + Math.floor(rnd() * 7), [0, 1, 7, 3], (q) => (q.length > 2 ? 0 : 12));
    let nav: Nav = initialNav();
    const trace: string[] = [];
    let closed = false;
    for (let i = 0; i < 60 && !closed; i++) {
      const key = ALL_KEYS[Math.floor(rnd() * ALL_KEYS.length)];
      trace.push(JSON.stringify(key));
      for (const tok of tokenize(key)) {
        const r = reduce(nav, parseKey(tok), env);
        nav = r.nav;
        closed = closed || r.effects.some((e) => e.type === "close");
        const items = env.items(nav).length;
        assert.ok(
          nav.section >= 0 && nav.section < env.sections(),
          `section out of range (seed ${seed}: ${trace.join(" ")})`,
        );
        assert.ok(
          nav.item >= 0 && nav.item < Math.max(1, items),
          `item out of range (seed ${seed}: ${trace.join(" ")})`,
        );
        assert.ok(
          nav.picker.cursor >= 0 && nav.picker.cursor < Math.max(1, env.pickerSpecs(nav).length),
          `picker cursor out of range (seed ${seed}: ${trace.join(" ")})`,
        );
      }
    }
    if (closed) continue;
    const budget = escapesToClose(nav);
    assert.ok(budget <= 3);
    let presses = 0;
    while (!closed && presses < 3) {
      const r = reduce(nav, { name: "esc" }, env);
      closed = r.effects.some((e) => e.type === "close");
      nav = r.nav;
      presses++;
    }
    assert.ok(
      closed && presses === budget,
      `Esc did not close within ${budget} presses (seed ${seed}: ${trace.join(" ")})`,
    );
  }
});

test("config navigation: Esc pops exactly one level; ← backs out when nothing adjusts; Ctrl+C closes anywhere", () => {
  const env = stubEnv(4, [3], () => 5);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  let nav = initialNav();
  nav = press(nav, "enter").nav;
  assert.equal(nav.focus, "items");
  nav = press(nav, "enter").nav; // item 0 opens the picker
  assert.equal(nav.focus, "picker");
  nav = press(nav, "char", "z").nav;
  assert.equal(nav.picker.query, "z");
  nav = press(nav, "left").nav; // query not empty: ← does nothing, backspace edits
  assert.equal(nav.focus, "picker");
  nav = press(nav, "backspace").nav;
  nav = press(nav, "backspace").nav; // empty query: ⌫ goes back
  assert.equal(nav.focus, "items");
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav; // item 2 has no actions
  nav = press(nav, "left").nav;
  assert.equal(nav.focus, "sections");
  assert.ok(press(nav, "esc").effects.some((e) => e.type === "close"));
  const deep = reduce(
    reduce(reduce(initialNav(), { name: "enter" }, env).nav, { name: "enter" }, env).nav,
    { name: "ctrl-c" },
    env,
  );
  assert.deepEqual(deep.effects, [{ type: "close" }]);
});

test("config navigation: criteria editor edits in place, saves on Enter, cancels on Esc, refuses empty text", () => {
  const env = stubEnv(4, [4], () => 1);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  let nav = initialNav();
  nav = press(nav, "enter").nav;
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav; // item 3 opens the editor with "hello"
  nav = press(nav, "enter").nav;
  assert.deepEqual([nav.focus, nav.editor], ["editor", { text: "hello", cursor: 5, purpose: "criteria" }]);
  nav = press(nav, "left").nav;
  nav = press(nav, "backspace").nav; // hel|o
  nav = press(nav, "char", "X").nav;
  assert.deepEqual(nav.editor, { text: "helXo", cursor: 4, purpose: "criteria" });
  const saved = press(nav, "enter");
  assert.deepEqual(saved.effects, [
    { type: "change", change: { kind: "tier", index: 0, patch: { criteria: "helXo" } } },
  ]);
  assert.equal(saved.nav.focus, "items");
  assert.deepEqual(press(press(nav, "ctrl-u").nav, "enter").effects, [], "empty text is not saved");
  assert.equal(press(press(nav, "ctrl-u").nav, "enter").nav.focus, "editor");
  const cancelled = press(nav, "esc");
  assert.deepEqual([cancelled.effects, cancelled.nav.focus], [[], "items"]);
  assert.equal(escapesToClose(nav), 3);
});
function mouseUi() {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const cfg = deepMerge(structuredClone(DEFAULT_CONFIG), {}) as AutorouterConfig;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  const changes: ConfigChange[] = [];
  const state = { closed: false, width: 100 };
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade,
      currentKey: () => "local/qwen",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => (changes.push(c), SAVED),
    },
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: state.width, rows: 40 }),
      requestRender: () => {},
      close: () => {
        state.closed = true;
      },
    },
  );
  const screen = () => ui.render(state.width);
  /** Press the mouse on the first panel row (below the title) that contains `text`. */
  const click = (text: string, button = "left") => {
    const rows = screen();
    const row = rows.findIndex((r, i) => i > 0 && r.includes(text));
    assert.ok(row > 0, `no row with "${text}" in:\n${rows.join("\n")}`);
    ui.handleMouse({ row, col: [...rows[row].slice(0, rows[row].indexOf(text))].length, button, action: "press" });
  };
  const crumb = () => screen()[0];
  return { ui, changes, state, screen, click, crumb };
}
test("config mouse: click a tier, step and cycle settings, right-click steps back, wheel scrolls", () => {
  const { ui, changes, click, crumb, screen } = mouseUi();
  click("standard");
  assert.match(crumb(), /Router › standard/);
  click("Thinking"); // enter-able: cycles the level
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { thinking: "medium" } });
  click("Max cost"); // adjust-only: steps up
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { select: { maxCost: 1 } } });
  click("Max cost", "right");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { select: { maxCost: 0 } } });
  const n = changes.length;
  click("Model ", "right"); // nothing to step down: no change, no back-out
  assert.equal(changes.length, n);
  assert.match(crumb(), /Router › standard/);
  ui.handleMouse({ row: 5, col: 40, button: "wheel-down", action: "press" });
  assert.ok(
    screen().some((r) => r.includes("❯ Criteria")),
    "wheel moved the cursor down one item",
  );
  ui.handleMouse({ row: 5, col: 40, button: "left", action: "release" });
  assert.equal(changes.length, n, "releases are ignored");
  click("Policy"); // another section: left pane switches
  assert.match(crumb(), /Router › Policy/);
});
test("config mouse: picker entries pin on click; clicking a section or the title leaves picker and editor", () => {
  const { changes, click, crumb } = mouseUi();
  click("simple");
  click("Model ");
  assert.match(crumb(), /simple › Model/);
  click("local/qwen ");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["local/qwen"] } });
  assert.match(crumb(), /Router › simple/);
  click("Criteria");
  assert.match(crumb(), /simple › Criteria/);
  click("complex"); // a section click cancels the editor
  assert.match(crumb(), /Router › complex/);
  click("Model ");
  click("standard"); // leaves the picker via the section list
  assert.match(crumb(), /Router › standard/);
});
test("config mouse: title click goes back one level and is a no-op on the section list; narrow layout works", () => {
  const { ui, click, crumb, state, screen } = mouseUi();
  const title = () => ui.handleMouse({ row: 0, col: 4, button: "left", action: "press" });
  title();
  assert.match(crumb(), /Router models/);
  assert.equal(state.closed, false, "title click never closes");
  click("simple");
  click("Model ");
  title();
  assert.match(crumb(), /Router › simple/);
  title();
  assert.match(crumb(), /Router models/);
  state.width = 40; // one pane at a time
  assert.ok(
    screen().some((r) => r.includes("Model pool")),
    "narrow shows the section list first",
  );
  click("complex");
  assert.match(crumb(), /Router › complex/);
  for (const row of screen()) assert.ok(cellW(row) <= 40);
});
test("config mouse: reducer ignores out-of-range targets and unknown buttons", () => {
  const env = stubEnv(4, [3], () => 2);
  const nav = initialNav();
  for (const target of [
    { t: "section" as const, index: 9 },
    { t: "item" as const, index: 9 },
    { t: "entry" as const, index: 0 },
    undefined,
  ]) {
    const r = reduceMouse(nav, { button: "left", target }, env);
    assert.deepEqual(r.effects, []);
    assert.equal(r.nav.focus === "picker" || r.nav.focus === "editor", false);
  }
  assert.deepEqual(reduceMouse(nav, { button: "middle", target: { t: "section", index: 1 } }, env).nav, nav);
});

test("config navigation: rename/new-tier editors refuse bad names; delete asks first and Esc/n cancel", () => {
  const env = stubEnv(4, [4], () => 1);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  const typeText = (nav: Nav, s: string) => [...s].reduce((n, ch) => press(n, "char", ch).nav, nav);
  const base: Nav = { ...initialNav(), focus: "editor", editor: { text: "", cursor: 0, purpose: "rename" } };
  assert.deepEqual(press(typeText(base, "taken"), "enter").effects, [], "taken name stays in the editor");
  assert.equal(press(typeText(base, "taken"), "enter").nav.focus, "editor");
  const ok = press(typeText(base, "mid"), "enter");
  assert.deepEqual(ok.effects, [{ type: "change", change: { kind: "renameTier", index: 0, name: "mid" } }]);
  const fresh = press(
    typeText({ ...base, section: 3, editor: { ...base.editor, purpose: "newTier" } }, "big"),
    "enter",
  );
  assert.deepEqual(fresh.effects, [{ type: "change", change: { kind: "addTier", name: "big" } }]);
  const confirm: Nav = { ...initialNav(), focus: "confirm" };
  assert.deepEqual(press(confirm, "enter").effects, [], "default choice is Cancel");
  assert.equal(press(confirm, "enter").nav.focus, "items");
  assert.deepEqual(press(confirm, "char", "y").effects, [{ type: "change", change: { kind: "deleteTier", index: 0 } }]);
  assert.deepEqual(press(press(confirm, "down").nav, "enter").effects, [
    { type: "change", change: { kind: "deleteTier", index: 0 } },
  ]);
  for (const k of [["esc"], ["char", "n"]] as const)
    assert.deepEqual([press(confirm, k[0], k[1]).effects, press(confirm, k[0], k[1]).nav.focus], [[], "items"]);
  assert.equal(escapesToClose(confirm), 3);
  assert.deepEqual(reduceMouse(confirm, { button: "left", target: { t: "entry", index: 1 } }, env).effects, [
    { type: "change", change: { kind: "deleteTier", index: 0 } },
  ]);
});
test("tier operations: add, rename, move and delete rewrite the config and everything that names a tier", () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({
      routing: {
        defaultTier: "standard",
        routeSubagents: {
          enabled: true,
          byRole: { task: "standard", plan: "x/y" },
          byAgentName: { explore: "simple" },
        },
      },
    }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const names = () => router.cfg.tiers.map((x) => x.name);
  const file = () => JSON.parse(fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8"));
  router.learning = emptyLearning();
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.saveLearning();

  assert.deepEqual(router.applyChange({ kind: "addTier", name: "huge" }), SAVED);
  assert.deepEqual(names(), ["simple", "standard", "complex", "huge"]);
  assert.equal(file().tiers.at(-1).name, "huge");
  assert.match(refusal(router.applyChange({ kind: "addTier", name: "HUGE" })), /already exists/);
  assert.match(refusal(router.applyChange({ kind: "addTier", name: "bad name" })), /start with a letter/);
  assert.match(refusal(router.applyChange({ kind: "renameTier", index: 0, name: "standard" })), /already exists/);
  assert.deepEqual(names(), ["simple", "standard", "complex", "huge"], "refusals change nothing");

  assert.deepEqual(router.applyChange({ kind: "renameTier", index: 1, name: "medium" }), SAVED);
  assert.deepEqual(names(), ["simple", "medium", "complex", "huge"]);
  assert.equal(router.cfg.routing.defaultTier, "medium");
  assert.deepEqual(router.cfg.routing.routeSubagents.byRole, { task: "medium", plan: "x/y" });
  assert.equal(router.learning.tiers.get("medium")?.n, 4, "learned stats follow the rename");
  assert.equal(router.learning.tiers.get("standard"), undefined);

  router.applyChange({ kind: "moveTier", index: 3, dir: -1 });
  assert.deepEqual(names(), ["simple", "medium", "huge", "complex"]);
  assert.deepEqual(
    router.applyChange({ kind: "moveTier", index: 3, dir: 1 }),
    { status: "unchanged" },
    "moving past the end is a no-op",
  );
  assert.deepEqual(names(), ["simple", "medium", "huge", "complex"]);

  assert.deepEqual(router.applyChange({ kind: "deleteTier", index: 1 }), SAVED);
  assert.deepEqual(names(), ["simple", "huge", "complex"]);
  assert.equal(router.cfg.routing.defaultTier, "huge", "default tier moves to the neighbour that took its place");
  assert.deepEqual(router.cfg.routing.routeSubagents.byRole, { task: "huge", plan: "x/y" });
  assert.equal(router.learning.tiers.get("medium"), undefined);
  router.applyChange({ kind: "deleteTier", index: 0 });
  assert.match(refusal(router.applyChange({ kind: "deleteTier", index: 0 })), /at least 2 tiers/);
  assert.equal(names().length, 2);
});
test("config UI: create, rename, reorder and delete a tier with keys and the mouse", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const names = () => router.cfg.tiers.map((x) => x.name);
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => router.applyChange(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const crumb = () => ui.render(100)[0];
  const type = (s: string) => ui.handleInput(s);
  const downs = (n: number) => type("\x1b[B".repeat(n));
  const clickText = (text: string) => {
    const rows = ui.render(100);
    const row = rows.findIndex((r, i) => i > 0 && r.includes(text));
    assert.ok(row > 0, `no row "${text}"`);
    ui.handleMouse({ row, col: rows[row].indexOf(text), button: "left", action: "press" });
  };
  downs(3); // the "New tier" section
  type("\r");
  assert.match(crumb(), /New tier/);
  type("\r"); // Create → name editor
  assert.match(crumb(), /New tier › Name/);
  type("taken-name!\r"); // invalid character: refused, still editing
  assert.match(crumb(), /New tier › Name/);
  type("\x15fast\r");
  assert.deepEqual(names(), ["simple", "standard", "complex", "fast"]);
  assert.match(crumb(), /Router › fast/, "the cursor follows the new tier");
  assert.ok(
    ui.render(100).some((r) => r.includes("❯ Criteria")),
    "lands on its Criteria row",
  );
  // Rename via the Name row
  downs(6);
  assert.ok(ui.render(100).some((r) => r.includes("❯ Name")));
  type("\r\x15quick\r");
  assert.deepEqual(names(), ["simple", "standard", "complex", "quick"]);
  // Rank: ← moves it down one
  downs(1);
  type("\x1b[D");
  assert.deepEqual(names(), ["simple", "standard", "quick", "complex"]);
  assert.match(crumb(), /Router › quick/, "cursor stays on the moved tier");
  // Delete: Enter on the Delete row asks; Esc cancels; confirming with a click deletes
  downs(1);
  type("\r");
  assert.match(crumb(), /quick › Delete/);
  type("\x1b");
  assert.equal(names().length, 4);
  type("\r");
  clickText("   Delete tier");
  assert.deepEqual(names(), ["simple", "standard", "complex"]);
  assert.match(crumb(), /Router models/, "back on the section list after a delete");
});

test("undo: restores the config file, tier names, default tier and learned stats, newest change first", () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ routing: { defaultTier: "standard", minConfidence: 0.6 } }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const file = () => JSON.parse(fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8"));
  router.learning = emptyLearning();
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.saveLearning();
  assert.equal(router.undoChange(), undefined, "no history outside the editor");
  router.applyChange({ kind: "set", path: "routing.minConfidence", value: 0.9 });
  assert.equal(router.undoDepth(), 0, "changes outside the editor are not recorded");
  router.beginHistory();
  router.applyChange({ kind: "set", path: "routing.minConfidence", value: 0.7 });
  router.applyChange({ kind: "renameTier", index: 1, name: "medium" });
  router.applyChange({ kind: "deleteTier", index: 0 });
  assert.match(refusal(router.applyChange({ kind: "deleteTier", index: 0 })), /at least 2/);
  assert.equal(router.undoDepth(), 3, "refused changes are not recorded");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["medium", "complex"],
  );
  assert.equal(router.undoChange(), "delete tier simple");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "medium", "complex"],
  );
  assert.equal(router.undoChange(), "rename standard → medium");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
  );
  assert.equal(router.cfg.routing.defaultTier, "standard");
  assert.equal(router.learning.tiers.get("standard")?.n, 4, "learned stats are back under the old name");
  assert.equal(router.learning.tiers.get("medium"), undefined);
  assert.equal(router.undoChange(), "routing.minConfidence = 0.7");
  assert.equal(file().routing.minConfidence, 0.9);
  assert.equal(router.undoChange(), undefined, "nothing left to undo");
  router.endHistory();
});
test("config navigation: ⌃Z undoes everywhere, plain u only where letters are not text", () => {
  const env = stubEnv(4, [4], () => 3);
  const undo = [{ type: "undo" }];
  for (const focus of ["sections", "items"] as const) {
    assert.deepEqual(reduce({ ...initialNav(), focus }, { name: "char", char: "u" }, env).effects, undo);
    assert.deepEqual(reduce({ ...initialNav(), focus }, { name: "ctrl-z" }, env).effects, undo);
  }
  for (const focus of ["picker", "editor", "confirm"] as const) {
    const nav: Nav = { ...initialNav(), focus };
    assert.deepEqual(reduce(nav, { name: "char", char: "u" }, env).effects, [], `u is text in ${focus}`);
    const r = reduce(nav, { name: "ctrl-z" }, env);
    assert.deepEqual([r.effects, r.nav.focus], [undo, "items"], `⌃Z leaves ${focus}`);
  }
  assert.equal(parseKey("\x1a").name, "ctrl-z");
  assert.equal(parseKey("\x1b[122;5u").name, "ctrl-z");
  assert.deepEqual(reduceMouse(initialNav(), { button: "left", target: { t: "undo" } }, env).effects, undo);
});
test("config UI: u and the footer button undo the last change; the cursor survives structural undo", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.beginHistory();
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => router.undoChange(),
      undoDepth: () => router.undoDepth(),
      apply: (c) => router.applyChange(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const screen = () => ui.render(100);
  const type = (s: string) => ui.handleInput(s);
  assert.ok(!screen().some((r) => r.includes("undo (")), "no undo button before any change");
  type("\r\x1b[B\x1b[B\x1b[C"); // simple › Thinking → next level
  const thinking = router.cfg.tiers[0].thinking;
  assert.notEqual(thinking, DEFAULT_CONFIG.tiers[0].thinking);
  assert.ok(screen().some((r) => r.includes("↶ undo (1)")));
  type("u");
  assert.equal(router.cfg.tiers[0].thinking, DEFAULT_CONFIG.tiers[0].thinking);
  assert.ok(screen().some((r) => r.includes("undid: simple: thinking")));
  type("u"); // nothing left
  assert.ok(screen().some((r) => r.includes("nothing to undo")));
  // create a tier, then undo it with the footer button: the cursor falls back to a valid section
  type("\x1b\x1b[B\x1b[B\x1b[B\r\r");
  type("extra\r");
  assert.equal(router.cfg.tiers.length, 4);
  const rows = screen();
  const row = rows.findIndex((r) => r.includes("↶ undo"));
  assert.ok(row > 0);
  ui.handleMouse({ row, col: rows[row].indexOf("↶"), button: "left", action: "press" });
  assert.equal(router.cfg.tiers.length, 3);
  assert.match(screen()[0], /Router models/, "back on the section list: the new tier's page no longer exists");
  assert.ok(screen().every((r) => cellW(r) <= 100));
  router.endHistory();
});

test("config: a section of the wrong type falls back to its defaults with a warning, never a throw", () => {
  const file = process.env.OMP_AUTOROUTER_CONFIG!;
  const cases: Array<[unknown, string]> = [
    [{ routing: null }, "routing"],
    [{ evaluator: 5 }, "evaluator"],
    [{ evaluator: { omp: null } }, "evaluator.omp"],
    [{ evaluator: { cache: "x" } }, "evaluator.cache"],
    [{ learning: "x" }, "learning"],
    [{ models: [] }, "models"],
    [{ circuitBreaker: null }, "circuitBreaker"],
    [{ logging: 1 }, "logging"],
    [{ backtest: false }, "backtest"],
    [{ routing: { routeSubagents: true } }, "routing.routeSubagents"],
  ];
  for (const [body, section] of cases) {
    fs.writeFileSync(file, JSON.stringify(body));
    const { config, warnings } = loadConfig(file);
    assert.ok(
      warnings.some((w) => w.fatal && w.path === section && w.message === "expected an object, using defaults"),
      `${JSON.stringify(body)} → ${warnings.map(warningText).join(" | ")}`,
    );
    assert.deepEqual(
      config,
      validateConfig(structuredClone(DEFAULT_CONFIG)).config,
      `${JSON.stringify(body)} loads as the defaults`,
    );
  }
  // the rest of a file with one bad section still applies
  fs.writeFileSync(file, JSON.stringify({ routing: null, learning: { minSamples: 9 }, tiers: "nope" }));
  const mixed = loadConfig(file);
  assert.equal(mixed.config.learning.minSamples, 9);
  assert.equal(mixed.config.routing.minConfidence, DEFAULT_CONFIG.routing.minConfidence);
  assert.equal(mixed.config.tiers.length, DEFAULT_CONFIG.tiers.length);
  // not an object at all, and not JSON at all
  for (const text of ["[]", "null", "7", "{ broken"]) {
    fs.writeFileSync(file, text);
    const r = loadConfig(file);
    assert.equal(r.config.routing.defaultTier, "standard", text);
    assert.ok(
      r.warnings.some((x) => x.message.includes("using defaults")),
      text,
    );
  }
});
test("handlers never throw: a broken config still registers /router, and a hostile context is contained", async () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ routing: null, circuitBreaker: { failureThreshold: 1 } }),
  );
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { gateway: m.gateway });
  await m.commands.router.handler("status", m.ctx);
  assert.match(
    JSON.stringify(m.host.messages.at(-1)),
    /routing: expected an object, using defaults/,
    "the report names the problem",
  );
  // Route one prompt so a retry/fallback has a routed model to blame; opening the circuit notifies through ctx.
  await m.handlers.input({ text: "why does the scheduler deadlock under heavy load?", source: "interactive" }, m.ctx);
  assert.equal(key(m.host.current), "cloud/top");
  const hostile = new Proxy(m.ctx, {
    get(target, prop) {
      if (prop === "agent") return { kind: "main", name: "main" };
      if (prop === "models") return Reflect.get(target, prop);
      throw new Error(`ctx.${String(prop)} exploded`);
    },
  });
  const events: Array<[string, unknown]> = [
    ["retry_fallback_applied", {}],
    ["auto_retry_start", {}],
    ["agent_end", { messages: [] }],
    ["session_start", {}],
    ["input", { text: "another prompt that needs routing please", source: "interactive" }],
    ["before_agent_start", { prompt: "yet another prompt that needs routing" }],
    ["before_subagent_spawn", { agent: "x" }],
    ["session_shutdown", {}],
  ];
  for (const [name, event] of events)
    await assert.doesNotReject(async () => m.handlers[name](event, hostile), `${name} leaked an exception`);
  await assert.doesNotReject(async () => m.commands.router.handler("status", hostile));
});
test("host handlers: a failure is logged under the event's name; none throws and none is silent", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { gateway: m.gateway });
  const broken = new Proxy(m.ctx, {
    get() {
      throw new Error("ctx exploded");
    },
  });
  const events: Array<[string, unknown]> = [
    ["session_start", {}],
    ["input", { text: "a prompt that needs routing", source: "interactive" }],
    ["before_agent_start", { prompt: "another prompt that needs routing" }],
    ["auto_retry_start", {}],
    ["retry_fallback_applied", {}],
    ["agent_end", { messages: [] }],
  ];
  for (const [name, event] of events) {
    assert.equal(await m.handlers[name](event, broken), undefined, `${name} answers undefined`);
    assert.ok(
      m.host.logs.includes(`error autorouter ${name}: ctx exploded`),
      `${name} logged its failure: ${m.host.logs.join(" | ")}`,
    );
  }
});
test("store and config files: only a missing file is treated as missing; other failures surface", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "narrow-"));
  const store = new Store(dir);
  // The rotation target is a non-empty directory, so the rename fails: the append must not go ahead as if nothing happened.
  fs.writeFileSync(path.join(dir, "log.jsonl"), "x".repeat(64));
  fs.mkdirSync(path.join(dir, "log.jsonl.1", "occupied"), { recursive: true });
  assert.throws(() => store.appendJsonl("log.jsonl", { a: 1 }, 32));
  assert.equal(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8"), "x".repeat(64));
  // No file yet is still fine.
  store.appendJsonl("fresh.jsonl", { a: 1 }, 32);
  assert.deepEqual(store.readJsonl("fresh.jsonl", asIs), [{ a: 1 }]);
  // A config path that cannot be resolved (a symlink loop) is an error, not "a new file" written over the link.
  const loop = path.join(dir, "loop.json");
  fs.symlinkSync(loop, loop);
  assert.throws(() => writeUserConfig(loop, { enabled: false }), /ELOOP/);
  assert.ok(fs.lstatSync(loop).isSymbolicLink(), "the link was left alone");
});
test("learning state that is not valid JSON is kept aside and reported, never overwritten in silence", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  const file = path.join(process.env.OMP_AUTOROUTER_STATE!, "learning.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  fs.writeFileSync(file, '{"v":1,"tiers":{"simple":{"bias":0.4');
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  assert.ok(
    router.warnings.some((w) => /learning state unreadable \(learning\.json is not valid JSON/.test(w)),
    router.warnings.join(" | "),
  );
  assert.equal(
    fs.readFileSync(`${file}.corrupt`, "utf8"),
    '{"v":1,"tiers":{"simple":{"bias":0.4',
    "the damaged file is kept",
  );
  assert.equal(fs.existsSync(file), false);
  // The next update starts from a clean state and is saved.
  router.reward({ id: "d1", tier: "simple", reward: -1, source: "explicit" });
  assert.equal(parseLearning(JSON.parse(fs.readFileSync(file, "utf8"))).tiers.get("simple")!.n, 1);
  fs.rmSync(`${file}.corrupt`);
  if (before === undefined) fs.rmSync(file);
  else fs.writeFileSync(file, before);
});
test("config paths: list containers are made from the next segment; unset closes gaps and ignores inherited keys", () => {
  const o: Record<string, unknown> = {};
  setPath(o, "tiers.0.thinking", "high");
  assert.equal(Array.isArray(o.tiers), true, "tiers is a list");
  assert.deepEqual(JSON.parse(JSON.stringify(o)), { tiers: [{ thinking: "high" }] }, "the value survives JSON");
  setPath(o, "routing.routeSubagents.byRole.task", "x/y");
  assert.deepEqual(o.routing, { routeSubagents: { byRole: { task: "x/y" } } });
  setPath(o, "a.1", "x");
  assert.equal(
    Array.isArray(o.a) && (o.a as unknown[])[1],
    "x",
    "a numeric last segment under a missing parent makes a list",
  );
  const list = { tiers: [{ n: "a" }, { n: "b" }, { n: "c" }] };
  assert.equal(unsetPath(list, "tiers.1"), true);
  assert.deepEqual(list.tiers, [{ n: "a" }, { n: "c" }], "no null hole");
  assert.equal(unsetPath({ a: 1 }, "toString"), false, "inherited keys are not removed");
  assert.equal(unsetPath({ a: { b: 1 } }, "a.b.c"), false);
  assert.equal(unsetPath({}, "constructor.name".replace("constructor", "x")), false);
  assert.throws(() => setPath({}, "a.__proto__.x", 1), /invalid path segment/);
});
test("/router config set: seeds tiers from the effective ones, refuses changes that would discard a section", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  const file = () => JSON.parse(fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8"));
  const out = plainRows(router.configCommand(["set", "tiers.0.thinking", "high"]));
  assert.match(out, /tiers\.0\.thinking = "high"/);
  assert.equal(file().tiers.length, 3, "all three tiers were written, not a list holding one field");
  assert.equal(file().tiers[0].thinking, "high");
  assert.equal(router.cfg.tiers[0].thinking, "high");
  assert.equal(router.cfg.tiers[1].name, "standard", "the other tiers are untouched");
  const before = fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8");
  for (const bad of [
    ["set", "tiers", "5"],
    ["set", "tiers", '["x"]'],
    ["set", "routing", "null"],
    ["set", "tiers.1.name", "constructor"],
    ["set", "tiers.1.name", "simple"],
    ["set", "tiers.1.name", "9 lives"],
    ["set", "tiers.1.model", "[]"],
  ]) {
    const refused = plainRows(router.configCommand(bad));
    assert.match(refused, /not saved: /, `${bad.join(" ")} → ${refused}`);
    assert.doesNotMatch(refused, / = /, "a refused change is not reported as made");
    assert.equal(
      fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8"),
      before,
      `${bad.join(" ")} must not touch the file`,
    );
  }
  // A value that is only adjusted is saved, and the adjustment is reported.
  const clamped = plainRows(router.configCommand(["set", "routing.minConfidence", "7"]));
  assert.match(clamped, /routing\.minConfidence = 1\n/);
  assert.match(clamped, /! routing\.minConfidence: 7 out of range \[0, 1\], clamped to 1/);
  router.configCommand(["unset", "routing.minConfidence"]);
  // removing a tier by path is fine down to two tiers; below that the file would stop meaning what it says
  assert.match(plainRows(router.configCommand(["unset", "tiers.2"])), /tiers\.2 reset to default/);
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard"],
  );
  const two = fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8");
  assert.match(plainRows(router.configCommand(["unset", "tiers.1"])), /not saved: tiers: need at least 2 valid tiers/);
  assert.equal(fs.readFileSync(process.env.OMP_AUTOROUTER_CONFIG!, "utf8"), two);
});
test("config file writes keep a symlink, the file's mode, and are private when new", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-cfg-"));
  const real = path.join(dir, "dotfiles", "router.json");
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, "{}\n", { mode: 0o644 });
  const link = path.join(dir, "config.json");
  fs.symlinkSync(real, link);
  writeUserConfig(link, { enabled: false });
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the link is still a link");
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { enabled: false }, "the file it points to was updated");
  assert.equal(fs.statSync(real).mode & 0o777, 0o644, "an existing file keeps its mode");
  const fresh = path.join(dir, "new", "config.json");
  writeUserConfig(fresh, { a: 1 });
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(fresh)).mode & 0o777, 0o700);
  assert.deepEqual(readUserConfig(fresh), { a: 1 });
  assert.equal(
    fs.readdirSync(path.dirname(fresh)).some((f) => f.endsWith(".tmp")),
    false,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
test("store: log lines that are not objects are skipped, the log rotates, tail reads stay correct, prompt hashes are keyed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-store-"));
  fs.chmodSync(dir, 0o755);
  const store = new Store(dir);
  fs.writeFileSync(path.join(dir, "x.jsonl"), 'null\n7\n"s"\n[1]\n{"a":1}\nnot json\n{"a":2}\n');
  assert.deepEqual(store.readJsonl("x.jsonl", asIs), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(store.readJsonl("x.jsonl", asIs, 1), [{ a: 2 }]);
  store.appendJsonl("x.jsonl", { a: 3 });
  assert.equal(fs.statSync(dir).mode & 0o077, 0, "a state directory that was group/world readable is closed");
  // rotation: past maxBytes the file moves to .1; reading sees both, oldest first
  const log = new Store(path.join(dir, "log"));
  for (let i = 0; i < 40; i++) log.appendJsonl("d.jsonl", { i, pad: "x".repeat(100) }, 1500);
  assert.ok(fs.existsSync(path.join(dir, "log", "d.jsonl.1")), "rotated");
  assert.ok(
    fs.statSync(path.join(dir, "log", "d.jsonl")).size < 3000 &&
      fs.statSync(path.join(dir, "log", "d.jsonl.1")).size < 3000,
    "both files stay bounded",
  );
  const all = log.readJsonl("d.jsonl", withI).map((r) => r.i);
  assert.deepEqual(
    all,
    [...all].sort((a, b) => a - b),
    "oldest first across the two files",
  );
  assert.equal(all.at(-1), 39);
  assert.ok(all.length > 10 && all.length < 40, `older records beyond two files are gone (${all.length} kept)`);
  assert.deepEqual(
    log.readJsonl("d.jsonl", withI, 3).map((r) => r.i),
    [37, 38, 39],
  );
  // a tail read of a big file returns the same newest records as a full read, in order
  const big = new Store(path.join(dir, "big"));
  for (let i = 0; i < 3000; i++) big.appendJsonl("b.jsonl", { i, pad: "y".repeat(300 + (i % 7)) });
  assert.deepEqual(
    big.readJsonl("b.jsonl", withI, 7).map((r) => r.i),
    [2993, 2994, 2995, 2996, 2997, 2998, 2999],
  );
  assert.equal(big.readJsonl("b.jsonl", asIs, 100_000).length, 3000, "a limit larger than the file reads it all");
  // keyed hashes: stable here, different elsewhere, not the plain digest
  const other = new Store(path.join(dir, "other"));
  const h = store.keyedHash("rename foo to bar");
  assert.equal(store.keyedHash("rename foo to bar"), h);
  assert.equal(new Store(dir).keyedHash("rename foo to bar"), h, "persisted salt");
  assert.notEqual(other.keyedHash("rename foo to bar"), h);
  assert.notEqual(h, hash64(normalizeForHash("rename foo to bar")), "not the unsalted digest a dictionary could match");
  assert.equal(fs.statSync(path.join(dir, "salt")).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("decisions carry a keyed prompt hash and the log is rotated by logging.maxBytes", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ logging: { maxBytes: 100_000 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  assert.equal(router.cfg.logging.maxBytes, 100_000);
  const text = "rename the variable foo to bar in the config loader";
  const d = await router.route(text, m.ctx, "input");
  assert.equal(d?.promptHash, router.store.keyedHash(normalizeForHash(text)));
  assert.notEqual(d?.promptHash, hash64(normalizeForHash(text)));
  const { warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), { logging: { maxBytes: 5 } }) as AutorouterConfig,
  );
  assert.ok(warnings.some((w) => /logging\.maxBytes: 5 out of range/.test(warningText(w))));
});
test("skip patterns: compiled once, matched against the start of the prompt, exponential shapes refused", () => {
  const { config, warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), {
      routing: { skipPatterns: ["^wip:", "(a+)+$", "(.*)*x", "(\\d+){2,}", "(ab)+c", "[unclosed"] },
    }) as AutorouterConfig,
  );
  assert.deepEqual(config.routing.skipPatterns, ["^wip:", "(ab)+c"]);
  assert.equal(warnings.filter((w) => /can take exponential time/.test(warningText(w))).length, 3);
  assert.equal(warnings.filter((w) => /invalid regex/.test(warningText(w))).length, 1);
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ routing: { skipPatterns: ["^wip:", "needle"] } }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  assert.equal(router.skipReason("wip: half done thought about the parser"), "skipPattern");
  assert.equal(router.skipReason("a normal prompt about the parser"), undefined);
  assert.equal(
    router.skipReason(`${"x".repeat(50_000)} needle`),
    undefined,
    "only the start of a very long prompt is matched",
  );
  assert.equal(router.skipReason(`needle ${"x".repeat(50_000)}`), "skipPattern");
  const started = performance.now();
  for (let i = 0; i < 200; i++) router.skipReason("another ordinary prompt about the scheduler");
  assert.ok(performance.now() - started < 500, "no per-prompt recompilation cost");
});
test("very long text is scrubbed at its two ends; tier criteria are length-capped", () => {
  const key = "sk-abcdefghijklmnopqrstuvwxyz";
  const text = `${key} start ${"filler ".repeat(700_000)} end ${key}`;
  assert.ok(text.length > 4_000_000);
  const started = performance.now();
  const out = redact(text);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)}ms`);
  assert.ok(out.length <= REDACT_MAX_CHARS + 10);
  assert.ok(!out.includes(key), "secrets at either end are gone");
  assert.ok(out.startsWith("[redacted:key] start") && out.endsWith("end [redacted:key]"));
  assert.equal(redact("short text with sk-abcdefghijklmnopqrstuvwxyz"), "short text with [redacted:key]");
  const long = "x".repeat(5000);
  const { config, warnings } = validateConfig(
    deepMerge(structuredClone(DEFAULT_CONFIG), {
      tiers: [
        { name: "a", model: "auto", criteria: long },
        { name: "b", model: "auto", criteria: "short" },
      ],
    }) as AutorouterConfig,
  );
  assert.equal(config.tiers[0].criteria.length, MAX_CRITERIA_CHARS);
  assert.ok(warnings.some((w) => /criteria: 5000 characters, cut to 2000/.test(warningText(w))));
  assert.equal(config.tiers[1].criteria, "short");
});

test("display width: CJK and emoji take two cells, combining marks none, sequences are one glyph", () => {
  const cases: Array<[string, number]> = [
    ["plain ascii", 11],
    ["日本語", 6],
    ["한국어", 6],
    ["🔍", 2],
    ["a🔍b", 4],
    ["e\u0301", 1],
    ["👨‍👩‍👧", 2],
    ["🇯🇵", 2],
    ["❤️", 2],
    ["👍🏽", 2],
    ["◈ ▰▱ ❯ › ✦ ⚖ ⚙ ⬢ ● ○ ✓ ✗ ⊘ ↶ ⏎ ⎋ ⌫ ⌃ ─ │ █ ░", 44],
    ["ｱｲｳ", 3],
    ["Ａ", 2],
    ["a\u200bb", 2],
    ["", 0],
  ];
  for (const [text, want] of cases) {
    assert.equal(cells(text), want, JSON.stringify(text));
    assert.equal(cells(text), Bun.stringWidth(text), `agrees with the runtime's own width for ${JSON.stringify(text)}`);
  }
  assert.deepEqual(graphemes("a👨‍👩‍👧e\u0301日"), ["a", "👨‍👩‍👧", "e\u0301", "日"]);
  assert.equal(sliceCells("日本語テキスト", 5), "日本", "never splits a wide glyph");
  assert.equal(clip("日本語テキスト", 7), "日本語…");
  assert.equal(clip("short", 10), "short");
  assert.equal(clip("anything", 0), "");
  assert.equal(pad("日本", 6), "日本  ");
  assert.equal(visible("a\x1b[31mb\nc\td\x07"), "a [31mb c d ");
});
test("rows are cut to terminal cells, whatever mix of wide glyphs, emoji, combining marks and control characters they hold", () => {
  const rnd = lcg(4242);
  const alphabet = [
    "a",
    "b",
    " ",
    "日",
    "本",
    "語",
    "🔍",
    "👨‍👩‍👧",
    "é",
    "e\u0301",
    "🇯🇵",
    "❤️",
    "\n",
    "\t",
    "\x1b[31m",
    "\u0000",
    "—",
    "◈",
    "ｱ",
    "\u200b",
  ];
  const tag = { fg: (tok: string, s: string) => `<${tok}>${s}</>` };
  for (let n = 0; n < 400; n++) {
    const word = (k: number) => Array.from({ length: k }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
    const row = [
      seg(word(1 + Math.floor(rnd() * 12)), "accent"),
      seg(word(Math.floor(rnd() * 20))),
      { t: "─", c: "dim", fill: true },
    ];
    for (const width of [1, 2, 3, 7, 20, 41]) {
      const laid = layoutRow(row, width);
      const text = laid.map((s) => s.t).join("");
      assert.ok(
        Bun.stringWidth(text) <= width,
        `layoutRow ${JSON.stringify(text)} is ${Bun.stringWidth(text)} cells at width ${width}`,
      );
      assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(text), "no control character survives");
      const fitted = fitRow(row.slice(0, 2), width)
        .map((s) => s.t)
        .join("");
      assert.equal(Bun.stringWidth(fitted), width, `fitRow pads to exactly ${width}: ${JSON.stringify(fitted)}`);
      const painted = renderRows([row], tag, width)[0];
      assert.ok(cellW(painted) <= width, `renderRows ${JSON.stringify(painted)}`);
    }
  }
  // a multi-line excerpt stored in a report is one row, however it was written
  const excerptRow = [seg("  "), seg("line one\nline two\x1b[2Jline three")];
  const out = plainRows([excerptRow], 30);
  assert.equal(out.split("\n").length, 1);
  assert.ok(Bun.stringWidth(out) <= 30 && !out.includes("\x1b"));
  // columns built from user text align by cells
  const rows = modelsRows({
    pool: [
      { key: "日本/モデル-1", price: 0, efforts: "low", tiers: [] },
      { key: "plain/model", price: 3, efforts: "high", tiers: [] },
    ],
    totalAvailable: 2,
    filters: { include: [], exclude: [], maxCost: 0, latestOnly: true },
    tiers: [],
  });
  const dataRows = plainRows(rows, 100)
    .split("\n")
    .filter((l) => /^\s+[12]\s/.test(l));
  assert.equal(dataRows.length, 2);
  const startOfPrice = (row: string) => Bun.stringWidth(row.slice(0, row.search(/free|\$3/)));
  assert.equal(
    startOfPrice(dataRows[0]),
    startOfPrice(dataRows[1]),
    "the price column starts at the same cell in both rows, wide glyphs or not",
  );
});
test("stored report rows: well-formed ones are drawn, anything else falls back instead of throwing", () => {
  const good = [
    [
      { t: "a", c: "accent" },
      { t: "─", fill: true },
    ],
    [],
  ];
  assert.deepEqual(storedRows(good), good);
  assert.deepEqual(
    storedRows([[{ t: "x", c: 5, extra: 1, fill: "yes" }]]),
    [[{ t: "x" }]],
    "unknown or mistyped fields are dropped",
  );
  for (const bad of [undefined, null, "rows", {}, [1], [[null]], [[{ c: "accent" }]], [[{ t: 5 }]], [["text"]]])
    assert.equal(storedRows(bad), undefined, JSON.stringify(bad));
  const m = mockHost(() => "simple");
  const renderers: Record<
    string,
    (msg: unknown, opts: unknown, theme: unknown) => { render(w: number): string[] } | undefined
  > = {};
  registerAutorouter(
    {
      ...(m.pi as object),
      registerMessageRenderer: (type: string, fn: never) => (renderers[type] = fn),
    } as unknown as ExtensionAPI,
    { gateway: m.gateway },
  );
  const draw = renderers["omp-autorouter.report"];
  assert.equal(draw({ details: { rows: "garbage" } }, {}, { fg: (_t: string, s: string) => s }), undefined);
  assert.equal(draw({ details: { rows: [[{ t: 5 }]] } }, {}, { fg: (_t: string, s: string) => s }), undefined);
  assert.deepEqual(draw({ details: { rows: good } }, {}, { fg: (_t: string, s: string) => s })?.render(10), [
    " a────────",
    " ",
  ]);
});
test("config UI: a short terminal still reaches every section, keeps the help and message rows, and scrolls the editor to the caret", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const mk = (rows: number, over: Partial<ConfigUiHost> = {}) => {
    const cfg = cfgWith({});
    const host: ConfigUiHost = {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade(),
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      apply: () => SAVED,
      undo: () => undefined,
      undoDepth: () => 0,
      ...over,
    };
    const changes: ConfigChange[] = [];
    const ui = new ConfigUi(
      { ...host, apply: (c) => (changes.push(c), host.apply(c)) },
      { fg: (_t: string, s: string) => s },
      { size: () => ({ columns: 100, rows }), requestRender: () => {}, close: () => {} },
    );
    return { ui, changes, screen: (w = 100) => ui.render(w) };
  };
  // 14 terminal rows: the panel has 10 lines; there are 8 sections plus headers
  const { ui, screen, changes } = mk(14);
  for (let i = 0; i < 7; i++) ui.handleInput("\x1b[B"); // → Learning, the last section
  const last = screen();
  assert.ok(
    last.some((r) => r.includes("❯ ✦ Learning")),
    `the selected section is on screen:\n${last.join("\n")}`,
  );
  const row = last.findIndex((r) => r.includes("Learning"));
  ui.handleInput("\x1b[A\x1b[A");
  const mid = screen();
  assert.ok(
    mid.some((r) => r.includes("❯ ⚖ Judge")),
    "scrolled back up with the cursor",
  );
  const listed = screen();
  const judgeRow = listed.findIndex((r) => r.slice(0, 26).includes("Judge"));
  assert.ok(judgeRow > 0);
  ui.handleMouse({ row: judgeRow, col: 5, button: "left", action: "press" });
  assert.match(screen()[0], /Router › Judge/, "a click lands on the section drawn on that row after scrolling");
  void row;
  void changes;
  // tier page in a short terminal: help line and a warning message stay inside the panel
  const warn = mk(14, {
    apply: () => ({ status: "saved", warnings: [{ path: "tiers[2]", message: "something to say", fatal: false }] }),
  });
  warn.ui.handleInput("\r\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[C");
  const tierPage = warn.screen();
  assert.ok(
    tierPage.some((r) => r.includes("tiers[2]: something to say")),
    `warning visible:\n${tierPage.join("\n")}`,
  );
  assert.ok(
    tierPage.some((r) => /Ceiling on input\+output|Smallest context|Only consider|Thinking level/.test(r)),
    "help line visible",
  );
  for (const r of tierPage) assert.ok(cellW(r) <= 100);
  // the criteria editor: 600 characters of CJK, caret at the end, then Home
  const long = "日本語の基準".repeat(100);
  const ed = mk(30, {
    cfg: () =>
      cfgWith({
        tiers: [
          { name: "a", model: "auto", criteria: long },
          { name: "b", model: "auto" },
        ],
      }),
  });
  ed.ui.handleInput("\r\x1b[B\r"); // tier a › Criteria → editor
  const atEnd = ed.screen(80);
  assert.ok(
    atEnd.some((r) => r.includes("▏")),
    "the caret is on screen at the end of a long text",
  );
  assert.ok(
    atEnd.some((r) => /line \d+\/\d+/.test(r)),
    "and the footer says where in the text it is",
  );
  ed.screen(80).forEach((r) => assert.ok(cellW(r) <= 80, `editor row too wide: ${cellW(r)}`));
  ed.ui.handleInput("\x1b[H"); // Home
  const atStart = ed.screen(80);
  assert.ok(
    atStart.some((r) => /▏日本語の基準/.test(r)),
    "Home scrolls back to the start",
  );
  assert.ok(atStart.some((r) => /line 1\//.test(r)));
});
test("editor text edits by glyph: the caret never splits an emoji sequence or an accented letter", () => {
  const env = stubEnv(4, [4], () => 1);
  const key = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env).nav;
  let nav: Nav = { ...initialNav(), focus: "editor", editor: { text: "a👨‍👩‍👧é", cursor: 3, purpose: "criteria" } };
  nav = key(nav, "left");
  assert.equal(nav.editor.cursor, 2, "one press moves over the whole family emoji");
  nav = key(nav, "backspace");
  assert.deepEqual([nav.editor.text, nav.editor.cursor], ["aé", 1], "backspace deletes the whole glyph");
  nav = key(nav, "char", "\u0301"); // a combining acute typed after the 'a'
  assert.deepEqual(
    [nav.editor.text, nav.editor.cursor],
    ["a\u0301é", 1],
    "joins the previous glyph; the caret stays after it",
  );
  nav = key(nav, "delete");
  assert.equal(nav.editor.text, "a\u0301", "delete removes the whole next glyph");
});

test("unknown settings warn with a did-you-mean hint; the defaults and the example config are clean", () => {
  assert.deepEqual(unknownKeyWarnings(DEFAULT_CONFIG), []);
  assert.deepEqual(
    unknownKeyWarnings(JSON.parse(fs.readFileSync(new URL("../config.example.json", import.meta.url), "utf8"))),
    [],
  );
  const w = unknownKeyWarnings({
    enabeld: true,
    routing: {
      minConfidance: 0.6,
      routeSubagents: { byRole: { anything: "goes" }, byAgentName: { x: "y" }, enabld: true },
    },
    evaluator: { omp: { timeoutMS: 100 }, backend: "old" },
    tiers: [{ name: "a", model: "auto", critera: "x", select: { prefr: "best" } }],
    zzzzzzzz: 1,
  });
  assert.deepEqual(w.map(warningText), [
    'enabeld: unknown setting, ignored (did you mean "enabled"?)',
    'routing.minConfidance: unknown setting, ignored (did you mean "minConfidence"?)',
    'routing.routeSubagents.enabld: unknown setting, ignored (did you mean "enabled"?)',
    'evaluator.omp.timeoutMS: unknown setting, ignored (did you mean "timeoutMs"?)',
    "evaluator.backend: unknown setting, ignored",
    'tiers[0].critera: unknown setting, ignored (did you mean "criteria"?)',
    'tiers[0].select.prefr: unknown setting, ignored (did you mean "prefer"?)',
    "zzzzzzzz: unknown setting, ignored",
  ]);
  assert.equal(suggestKey("confidenceTreshold", ["minConfidence", "confidenceThreshold"]), "confidenceThreshold");
  assert.equal(suggestKey("completelyDifferent", ["enabled", "routing"]), undefined);
  // through the loader, and through validateConfig for the editor's per-section filter
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ routing: { minConfidance: 0.9 } }));
  const loaded = loadConfig(process.env.OMP_AUTOROUTER_CONFIG);
  assert.ok(loaded.warnings.some((x) => x.path === "routing.minConfidance" && x.message.startsWith("unknown setting")));
  assert.equal(loaded.config.routing.minConfidence, 0.5, "the typo did not change the setting");
  assert.deepEqual(validateConfig(DEFAULT_CONFIG).warnings, []);
});
test("circuit breaker: opens after N failures in a row, half-opens after the cooldown, trial decides", () => {
  let now = 1_000;
  const cfg = { enabled: true, failureThreshold: 2, cooldownMs: 10_000 };
  const b = new CircuitBreaker(
    () => cfg,
    () => now,
  );
  assert.equal(b.failure("a/x", "provider retry"), false);
  assert.equal(b.state("a/x"), "closed");
  assert.equal(b.failure("a/x", "provider retry"), true, "the failure that opens it says so");
  assert.equal(b.failure("a/x", "again"), false, "already open");
  assert.deepEqual([...b.blocked()], ["a/x"]);
  now += 9_999;
  assert.equal(b.state("a/x"), "open");
  assert.equal(b.snapshot()[0].retryInMs, 1);
  now += 1;
  assert.equal(b.state("a/x"), "half-open");
  assert.deepEqual([...b.blocked()], [], "half-open allows the trial");
  assert.equal(b.failure("a/x", "trial failed"), true, "a failed trial reopens with a fresh cooldown");
  assert.equal(b.state("a/x"), "open");
  now += 10_000;
  b.success("a/x");
  assert.equal(b.state("a/x"), "closed");
  assert.deepEqual(b.snapshot(), []);
  // a success in between resets the streak; other models are independent; disabled never opens
  b.failure("a/y", "f");
  b.success("a/y");
  assert.equal(b.failure("a/y", "f"), false);
  b.failure("b/z", "f");
  b.failure("b/z", "f");
  assert.deepEqual(
    b.snapshot().map((s) => [s.key, s.state]),
    [
      ["b/z", "open"],
      ["a/y", "closed"],
    ],
  );
  assert.equal(b.reset("b/z"), 1);
  assert.equal(b.reset(), 1);
  const off = new CircuitBreaker(
    () => ({ ...cfg, enabled: false }),
    () => now,
  );
  off.failure("a/x", "f");
  off.failure("a/x", "f");
  assert.equal(off.blocked().size, 0);
});
test("circuit breaker: blocked models are skipped; auto takes the nearest model without shifting other tiers", () => {
  const cfg = deepMerge(structuredClone(DEFAULT_CONFIG), {}) as AutorouterConfig;
  const base = cfg.tiers.map((t, i) => key(resolveTier(t, cfg, facade(), { index: i }).model));
  const second = base[1];
  assert.ok(second);
  const blocked = new Set([second]);
  const after = cfg.tiers.map((t, i) => key(resolveTier(t, cfg, facade(), { index: i, blocked }).model));
  assert.equal(after[0], base[0]);
  assert.equal(after[2], base[2], "other tiers keep their models");
  assert.notEqual(after[1], base[1]);
  assert.ok(after[1], "the tier still resolves, to the nearest pool model");
  const pinned = { ...cfg.tiers[1], model: ["cloud/mid-2", "local/qwen"] };
  const r = resolveTier(pinned, cfg, facade(), { index: 1, blocked: new Set(["cloud/mid-2"]) });
  assert.equal(key(r.model), "local/qwen");
  assert.deepEqual(r.tried.map(formatCandidate), ["cloud/mid-2 (circuit open)", "local/qwen"]);
  assert.equal(
    resolveTier(pinned, cfg, facade(), { index: 1, blocked: new Set(["cloud/mid-2", "local/qwen"]) }).model,
    undefined,
  );
});
test("circuit breaker: retries on the router's model open the circuit; routing then avoids it; manual switches are not blamed", async () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 } }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const d1 = await router.route("rename the variable foo to bar in utils", m.ctx, "input");
  assert.equal(d1?.targetModelId, "local/qwen");
  assert.deepEqual(d1?.tried, ["auto"]);
  const outcomesLog = () =>
    fs
      .readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"kind":"outcome"') && l.includes('"auto_retry"')).length;
  const retriesBefore = outcomesLog();
  router.onRetry("someone/else", m.ctx); // the session is no longer on the router's pick: not its failure
  assert.equal(router.breaker.state("local/qwen"), "closed");
  assert.equal(outcomesLog(), retriesBefore, "and the routed tier is not charged for it either");
  router.onRetry("local/qwen", m.ctx);
  assert.equal(router.breaker.snapshot()[0].failures, 1);
  assert.equal(outcomesLog(), retriesBefore + 1, "the retry of the router's own pick is logged (stats only)");
  router.onRetry("local/qwen", m.ctx);
  assert.equal(router.breaker.snapshot()[0].failures, 1, "one failure per routed turn");
  await router.route("rename the variable bar to baz in helpers", m.ctx, "input");
  router.onFallback(m.ctx, { from: "some/other-model" });
  assert.equal(
    router.breaker.state("local/qwen"),
    "closed",
    "a fallback away from a different model is not the router's failure",
  );
  router.onFallback(m.ctx, {});
  assert.equal(router.breaker.state("local/qwen"), "closed", "nor is one that does not say what failed");
  router.onFallback(m.ctx, { from: "local/qwen:high" });
  assert.equal(router.breaker.state("local/qwen"), "open", "second failing turn opens the circuit");
  assert.ok(
    m.host.notifications.some((n) => /circuit open for local\/qwen \(provider fallback\)/.test(n)),
    m.host.notifications.join("|"),
  );
  const d3 = await router.route("rename the variable baz to qux in config", m.ctx, "input");
  assert.notEqual(d3?.targetModelId, "local/qwen");
  assert.ok(d3?.targetModelId, "still routed, to the nearest model");
  assert.deepEqual(d3?.circuit, ["local/qwen"]);
  assert.match(d3?.tried?.[0] ?? "", /auto/);
  // a clean turn on the model it was moved to clears an earlier, below-threshold failure there; reset closes the open one
  const alt = d3?.targetModelId ?? "";
  router.breaker.failure(alt, "an earlier hiccup");
  assert.deepEqual(
    router.breaker
      .snapshot()
      .filter((x) => x.key === alt)
      .map((x) => [x.state, x.failures]),
    [["closed", 1]],
  );
  router.onAgentEnd([{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }], alt, m.ctx);
  assert.equal(
    router.breaker.snapshot().some((x) => x.key === alt),
    false,
    "the clean turn made the model forget its failure",
  );
  assert.match(plainRows(router.breakerView([])), /✗ local\/qwen\s+open, trial in/);
  assert.match(plainRows(router.breakerView(["reset"])), /1 circuit closed/);
  assert.equal(router.breaker.blocked().size, 0);
  assert.match(plainRows(router.breakerView(["reset", "nope/model"])), /no failures on record/);
});
test("circuit breaker: a turn that ends in an error is a failure, never a clean turn", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ circuitBreaker: { failureThreshold: 2 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const turn = async (prompt: string, stopReason: string | undefined, current = "local/qwen") => {
    await router.route(prompt, m.ctx, "input");
    const before = router.learning.tiers.get("simple")?.n ?? 0;
    router.onAgentEnd(
      stopReason
        ? [
            { role: "user", content: "x" },
            { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason },
          ]
        : [],
      current,
      m.ctx,
    );
    return (router.learning.tiers.get("simple")?.n ?? 0) - before;
  };
  assert.equal(await turn("rename the variable foo to bar in utils", "error"), 0, "no turn_ok for an errored turn");
  assert.deepEqual(
    router.breaker.snapshot().map((s) => [s.key, s.failures, s.lastFailure]),
    [["local/qwen", 1, "turn ended in an error"]],
  );
  assert.equal(
    await turn("rename the variable bar to baz in helpers", "aborted"),
    1,
    "a user abort is a normal end of turn",
  );
  assert.equal(await turn("rename the variable baz to qux in config", "length"), 1, "a length cut-off is not an error");
  assert.equal(router.breaker.state("local/qwen"), "closed", "a clean turn cleared the earlier failure");
  assert.equal(await turn("rename the variable qux to foo in tests", "error", "someone/else"), 0);
  assert.equal(router.breaker.state("local/qwen"), "closed", "after a manual /model the error is not the router's");
  await turn("rename the variable foo to bar in docs", "error");
  await turn("rename the variable bar to baz in notes", "error");
  assert.equal(router.breaker.state("local/qwen"), "open", "two errored turns in a row open the circuit");
  assert.equal(
    await turn("rename the variable baz to qux in scripts", undefined),
    1,
    "a turn with no assistant message at all counts as clean, as before",
  );
});

test("circuit breaker: a refused switch counts as a failure; a clean turn clears the streak", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ circuitBreaker: { failureThreshold: 3 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const pi = m.pi as unknown as { setModel: (x: CatalogModel) => Promise<boolean> };
  const real = pi.setModel;
  pi.setModel = async () => false;
  const d = await router.route("fix the typo in the readme heading", m.ctx, "input");
  assert.equal(d?.reason, "setModel_refused");
  assert.equal(router.breaker.snapshot()[0]?.lastFailure, "switch refused");
  pi.setModel = real;
  await router.route("fix the other typo in the readme body", m.ctx, "input");
  router.onAgentEnd();
  assert.deepEqual(router.breaker.snapshot(), [], "success closes the circuit and forgets the failures");
});
test("the router takes its clock, randomness, config file and state directory from what it is given", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "deps-"));
  const configFile = path.join(dir, "my-config.json");
  const stateDir = path.join(dir, "my-state");
  fs.writeFileSync(configFile, JSON.stringify({ learning: { exploreRate: 0.5, minSamples: 0 } }));
  // The environment points somewhere else, and says something else.
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ enabled: false }));
  const m = mockHost(() => "standard");
  let clock = 42_000;
  const router = new Autorouter(m.pi, {
    gateway: m.gateway,
    now: () => clock,
    random: () => 0.25,
    configFile,
    stateDir,
  });
  assert.equal(router.cfg.enabled, true, "the given config file is the one that is read");
  const d = await router.route("add a retry to the upload helper", m.ctx, "input");
  assert.equal(d?.ts, 42_000);
  assert.equal(d?.id, "weo-9", "the id is made from the given clock and randomness");
  assert.deepEqual([d?.reason, d?.selectedTier], ["explore", "simple"], "exploration draws from the given randomness");
  const logged = fs.readFileSync(path.join(stateDir, "decisions.jsonl"), "utf8");
  assert.ok(logged.includes('"id":"weo-9"'), "the decision is logged in the given state directory");
  // An outcome is stamped with the clock as it is when it happens.
  clock = 43_500;
  assert.equal(router.reward({ id: "weo-9", tier: "simple", reward: 1, source: "explicit" }).ts, 43_500);
  assert.equal(router.learning.updatedAt, 43_500);
  // A config edit goes to the given file, and the path shown is that file.
  assert.match(plainRows(router.configCommand(["set", "routing.notify", "true"])), new RegExp(`file\\s+${configFile}`));
  assert.deepEqual(readUserConfig(configFile).routing, { notify: true });
  assert.deepEqual(readUserConfig(process.env.OMP_AUTOROUTER_CONFIG!), { enabled: false });
});
test("dry run: classifies and logs, never switches, learns nothing; the session toggle overrides the config", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ routing: { dryRun: true, notify: true } }));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const d = await router.route("why does the scheduler deadlock under load, dry?", m.ctx, "input");
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(key(m.host.current), "p/start");
  assert.equal(m.host.thinking, "medium");
  assert.deepEqual(
    [d?.dryRun, d?.wouldSwitch, d?.action, d?.selectedTier, d?.targetModelId, d?.thinking],
    [true, true, "keep", "complex", "cloud/top", "high"],
  );
  assert.match(m.host.status, /complex.* dry/);
  assert.ok(
    m.host.notifications.some((n) => /dry run.*would switch → cloud\/top high/.test(n)),
    m.host.notifications.join("|"),
  );
  router.onAgentEnd();
  assert.equal(router.learning.tiers.size, 0, "no turn_ok outcome for a turn that was not routed");
  assert.match(plainRows(router.feedback(true)), /was a dry run/);
  assert.match(renderStatusPlain(router.statusView(m.ctx)), /dry run/);
  assert.match(plainRows(router.logView(1)), /⊘ would → cloud\/top/);
  const toggled = plainRows((await router.command("dryrun off", m.ctx)) as never);
  assert.match(toggled, /dry run off/);
  const live = await router.route("why does the scheduler deadlock under load, live?", m.ctx, "input");
  assert.equal(live?.action, "switch");
  assert.equal(key(m.host.current), "cloud/top");
  assert.equal(live?.dryRun, undefined);
  assert.match(plainRows((await router.command("dryrun on", m.ctx)) as never), /dry run on/);
  assert.match(plainRows((await router.command("dryrun maybe", m.ctx)) as never), /usage/);
  // nothing would change when the session is already on the target
  const same = await router.route("why does the scheduler deadlock under load, again?", m.ctx, "input");
  assert.deepEqual([same?.dryRun, same?.wouldSwitch], [true, false]);
});
test("/router explain: one decision in full, in the style of the other reports", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  let choice = "complex";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.saveLearning();
  const d = await router.route("explain this decision for me please", m.ctx, "input:interactive");
  router.feedback(false, "too slow");
  const text = plainRows((await router.command("explain", m.ctx)) as never);
  for (const section of ["Classification", "Learning", "Policy", "Resolution", "Outcome"])
    assert.match(text, new RegExp(`── ${section} `));
  assert.ok(text.includes(`◈ decision  ${d?.id}`));
  assert.match(text, /judge\s+jev\s+·\s+\d+ms/);
  assert.match(text, /◈ complex\s+█+░*\s+0\.900\s+◀ judge/);
  assert.match(text, /because\s+confident enough: routed to complex/);
  assert.match(text, /✓ auto\s+picked/);
  assert.match(text, /result\s+→ switched to cloud\/top\s+·\s+thinking high/);
  assert.match(text, /−1\.00\s+explicit\s+too slow/);
  // by (partial) id, as shown by /router log; unknown and ambiguous ids say so
  const part = (d?.id ?? "").slice(-6);
  assert.match(plainRows((await router.command(`explain ${part}`, m.ctx)) as never), new RegExp(`decision  ${d?.id}`));
  assert.match(plainRows((await router.command("explain zzzz-nope", m.ctx)) as never), /no decision matches/);
  assert.match(plainRows((await router.command("explain -", m.ctx)) as never), /matches \d+ decisions/);
  assert.match(plainRows(router.logView(5)), new RegExp(`${d?.id}`));
  // below the gate, unresolved and dry decisions explain themselves
  choice = "simple";
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ routing: { minConfidence: 0.95, dryRun: true } }),
  );
  router.reload();
  await router.route("explain the uncertain dry one please", m.ctx, "input");
  const dry = plainRows((await router.command("explain", m.ctx)) as never);
  assert.match(dry, /dry run/);
  assert.match(dry, /because\s+below the gate \(confidence 0\.90, needs ≥ 0\.95\): used the default tier standard/);
  assert.match(dry, /⊘ would switch to/);
  assert.match(dry, /nothing was routed, so there is no outcome/);
  // widths
  const tag = { fg: (t: string, s: string) => `<${t}>${s}</>` };
  for (const w of [24, 60])
    for (const r of renderRows(router.explainView(), tag, w)) assert.ok(cellW(r) <= w, `explain row too wide at ${w}`);
  assert.match(renderRows(router.explainView(), tag, 100).join("\n"), /<warning> {2}· {2}dry run<\/>/);
});

/** An editor over the default config with a stub host; `over` replaces host members. */
function editorWith(over: Partial<ConfigUiHost>, onRender: (ui: ConfigUi) => void = () => {}) {
  const cfg = cfgWith({});
  const state = { closed: false };
  const host: ConfigUiHost = {
    cfg: () => cfg,
    catalog: () => CATALOG,
    facade: () => facade(),
    currentKey: () => "local/qwen",
    judges: async () => [],
    judgeStatus: () => ({}),
    apply: () => SAVED,
    undo: () => undefined,
    undoDepth: () => 0,
    ...over,
  };
  // The undo depth follows the saved changes, as the real host reports it.
  let written = 0;
  const inner = host.apply;
  host.apply = (c) => {
    const result = inner(c);
    if (result.status === "saved") written++;
    return result;
  };
  if (!over.undoDepth) host.undoDepth = () => written;
  const ui: ConfigUi = new ConfigUi(
    host,
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: 100, rows: 40 }),
      requestRender: () => onRender(ui),
      close: () => {
        state.closed = true;
      },
    },
  );
  return { ui, state, screen: () => ui.render(100).join("\n") };
}

test("editor: a failed judge listing is asked for once, shown, and retried only on Enter", async () => {
  let calls = 0;
  let fail = true;
  // The host repaints whenever asked, as omp does; with a load triggered from render that is an endless loop.
  const { ui, screen } = editorWith(
    {
      judges: async () => {
        calls++;
        if (fail) throw new Error("gateway down");
        return [{ id: "typesafe/jev-1", api: "typesafe" }];
      },
    },
    (view) => view.render(100),
  );
  ui.handleInput("\x1b[B".repeat(5)); // rest the cursor on Judge: the right pane shows it
  await flush();
  assert.equal(calls, 1, "asked when the cursor reached the section, before anything was drawn");
  assert.match(screen(), /Judge/);
  await flush();
  for (let i = 0; i < 50; i++) screen();
  await flush();
  assert.equal(calls, 1, "repaints must not ask again");
  assert.match(screen(), /unavailable\s+gateway down/);
  ui.handleInput("\r\x1b[B"); // into the section, onto the "unavailable" row
  assert.match(screen(), /❯ unavailable/);
  ui.handleInput("\r");
  await flush();
  assert.equal(calls, 2, "Enter on the row asks again");
  assert.match(screen(), /unavailable\s+gateway down/);
  fail = false;
  ui.handleInput("\r");
  await flush();
  assert.equal(calls, 3);
  assert.match(screen(), /typesafe\/jev-1/);
  assert.doesNotMatch(screen(), /unavailable/);
  for (let i = 0; i < 20; i++) screen();
  await flush();
  assert.equal(calls, 3, "a loaded list is not fetched again");
  // a host that throws instead of rejecting is handled the same way
  let syncCalls = 0;
  const sync = editorWith({
    judges: () => {
      syncCalls++;
      throw new Error("no gateway");
    },
  });
  sync.ui.handleInput("\x1b[B".repeat(5));
  sync.screen();
  await flush();
  assert.match(sync.screen(), /unavailable\s+no gateway/);
  assert.equal(syncCalls, 1);
});
test("editor: a change or undo that cannot be saved is reported in the panel, not thrown at the host", () => {
  let broken = true;
  const applied: ConfigChange[] = [];
  const { ui, state, screen } = editorWith({
    apply: (c) => {
      if (broken) throw new SyntaxError("JSON Parse error: Property name must be a string literal");
      applied.push(c);
      return SAVED;
    },
    undo: () => {
      throw new Error("EROFS: read-only file system");
    },
    undoDepth: () => applied.length + 1,
  });
  ui.handleInput("\x1b[B\x1b[B\r"); // complex tier
  ui.handleInput("\x1b[B\x1b[B"); // Thinking
  assert.doesNotThrow(() => ui.handleInput("\x1b[C"));
  assert.match(screen(), /not saved: JSON Parse error/);
  assert.doesNotMatch(screen(), /1 saved/, "a failed change is not counted as saved");
  assert.doesNotThrow(() => ui.handleInput("u"));
  assert.match(screen(), /not undone: EROFS/);
  assert.doesNotThrow(() => ui.handleMouse({ row: 0, col: 3, button: "left", action: "press" }));
  // the editor still works once the file is fixed, and still closes
  broken = false;
  ui.handleInput("\r\x1b[C"); // back into the tier; the cursor is still on Thinking
  assert.deepEqual(applied, [{ kind: "tier", index: 2, patch: { thinking: "xhigh" } }]);
  assert.match(screen(), /1 saved/);
  ui.handleInput("\x1b\x1b");
  assert.equal(state.closed, true);
});
test("editor: guardView reports the first exception from any entry point once and goes inert", () => {
  const errors: unknown[] = [];
  let explode = false;
  const calls: string[] = [];
  const inner: GuardedView = {
    render: (w) => {
      if (explode) throw new Error("render blew up");
      return [`w=${w}`];
    },
    handleInput: (d) => void calls.push(`key:${d}`),
    paste: (text) => void calls.push(`paste:${text}`),
    handleMouse: () => {
      throw new Error("mouse blew up");
    },
  };
  const view = guardView(inner, (err) => errors.push(err));
  assert.deepEqual(view.render(7), ["w=7"]);
  view.handleInput("a");
  view.paste("b");
  assert.deepEqual(calls, ["key:a", "paste:b"]);
  explode = true;
  assert.deepEqual(view.render(7), [], "a throwing paint draws nothing");
  assert.equal(errorMessage(errors[0]), "render blew up");
  view.handleInput("c");
  view.handleMouse({ row: 0, col: 0, button: "left", action: "press" });
  explode = false;
  assert.deepEqual(view.render(7), []);
  assert.deepEqual(calls, ["key:a", "paste:b"], "nothing reaches a view that failed");
  assert.equal(errors.length, 1, "reported once");
  const mouse = guardView(inner, (err) => errors.push(err));
  assert.doesNotThrow(() => mouse.handleMouse({ row: 0, col: 0, button: "left", action: "press" }));
  assert.equal(errorMessage(errors[1]), "mouse blew up");
});
test("editor: configure() always ends the undo history, falls back when the node view fails, and closes on an editor error", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  type Plain = { render(w: number): string[]; handleInput(d: string): void };
  const tui = { size: () => ({ columns: 100, rows: 40 }), requestRender() {} };
  const theme = { fg: (_t: string, s: string) => s };
  const withCustom = (custom: (factory: (...a: unknown[]) => unknown) => Promise<unknown>, models = m.ctx.models) =>
    ({
      ...(m.ctx as object),
      mode: "tui",
      models,
      ui: { ...(m.ctx.ui as object), custom },
    }) as unknown as ExtensionContext;
  /** A host that mounts the view and runs `drive` against it; resolves when the view calls done. */
  const mount = (drive: (view: Plain) => void) => (factory: (...a: unknown[]) => unknown) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    drive(factory(tui, theme, {}, resolve) as Plain);
    return promise;
  };
  const noNode = async () => undefined;

  // 1. the host rejects the dialog: the error surfaces, and later changes are not recorded as undoable
  await assert.rejects(
    router.configure(
      withCustom(async () => Promise.reject(new Error("dialog aborted"))),
      noNode,
    ),
    /dialog aborted/,
  );
  router.applyChange({ kind: "set", path: "routing.minConfidence", value: 0.7 });
  assert.equal(router.undoDepth(), 0, "history ended although the dialog failed");

  // 2. the node view throws while mounting: the plain keys-only view is used instead
  let frames = 0;
  const saved = await router.configure(
    withCustom(
      mount((view) => {
        frames = view.render(100).length;
        view.handleInput("\x1b[B\x1b[B\r\x1b[B\x1b[B\x1b[C"); // complex › Thinking → next
        view.handleInput("\x1b\x1b");
      }),
    ),
    async () => ({
      configNode: () => {
        throw new Error("jsx runtime mismatch");
      },
    }),
  );
  assert.ok(frames > 10, "the fallback view rendered");
  assert.ok(
    m.host.logs.some((l) => /^warn autorouter: the editor's node view did not mount \(jsx runtime mismatch\)/.test(l)),
    "the reason the node view was not used is logged",
  );
  assert.equal(saved, 1);
  assert.equal(router.cfg.tiers[2].thinking, "xhigh");
  assert.equal(router.undoDepth(), 0);

  // 3. the editor itself throws (model catalog unavailable mid-session): it closes, says why, and cleans up
  let afterError: string[] = ["not rendered"];
  const brokenModels = {
    ...m.ctx.models,
    list: () => {
      throw new Error("catalog unavailable");
    },
  } as typeof m.ctx.models;
  await assert.rejects(
    router.configure(
      withCustom(
        mount((view) => {
          assert.doesNotThrow(() => view.render(100));
          assert.doesNotThrow(() => view.handleInput("\r"));
          afterError = view.render(100);
        }),
        brokenModels,
      ),
      noNode,
    ),
    /the editor closed after an error: catalog unavailable/,
  );
  assert.deepEqual(afterError, [], "the failed view draws nothing and takes no more input");
  router.applyChange({ kind: "unset", path: "routing.minConfidence" });
  assert.equal(router.undoDepth(), 0);
});

test("editor input: bracketed paste is one insert, line breaks become spaces, text is capped, Alt chords are ignored", () => {
  const env = stubEnv(4, [4], () => 3);
  const crit: Nav = { ...initialNav(), focus: "editor", editor: { text: "ab", cursor: 1, purpose: "criteria" } };
  assert.deepEqual(tokenize("x\x1b[200~line1\nline2\x1b[201~y"), ["x", "\x1b[200~line1\nline2\x1b[201~", "y"]);
  assert.deepEqual(tokenize("\x1b[200~unterminated\r\ntext"), ["\x1b[200~unterminated\r\ntext"]);
  assert.deepEqual(parseKey("\x1b[200~a\x1b[201~"), { name: "paste", text: "a" });
  // pasted into the editor: not executed as keys
  let nav = crit;
  for (const tok of tokenize("\x1b[200~X\nuq \x1b[31mY\x1b[201~")) nav = reduce(nav, parseKey(tok), env).nav;
  assert.deepEqual(
    [nav.focus, nav.editor.text, nav.editor.cursor],
    ["editor", "aX uq [31mYb", 11],
    "newline became a space; letters were text, not commands; control characters dropped",
  );
  // on the section list a paste does nothing at all (no `q` to close, no `u` to undo)
  const list = reduce({ ...initialNav() }, { name: "paste", text: "quq" }, env);
  assert.deepEqual([list.effects, list.nav.focus], [[], "sections"]);
  // length limits: criteria 2000, names 24, search 200
  const big = reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "criteria" } },
    { name: "paste", text: "日".repeat(5000) },
    env,
  ).nav;
  assert.equal(graphemes(big.editor.text).length, 2000);
  const full = reduce(big, { name: "char", char: "x" }, env).nav;
  assert.equal(full.editor.text, big.editor.text, "typing past the limit is ignored");
  const name = reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "rename" } },
    { name: "paste", text: "a".repeat(100) },
    env,
  ).nav;
  assert.equal(name.editor.text.length, 24);
  const search = reduce({ ...initialNav(), focus: "picker" }, { name: "paste", text: "q".repeat(500) }, env).nav;
  assert.equal(search.picker.query.length, 200);
  // a 200 KB paste is one edit, not 200,000 reductions
  const started = performance.now();
  reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "criteria" } },
    { name: "paste", text: "z".repeat(200_000) },
    env,
  );
  assert.ok(performance.now() - started < 100, `paste took ${Math.round(performance.now() - started)}ms`);
  // Alt/Super chords are not text and not commands; a lone Esc still is Esc
  for (const seq of ["\x1b[113;3u", "\x1b[117;9u", "\x1b[98;3u", "\x1bb", "\x1bq", "\x1bu"])
    assert.equal(parseKey(seq).name, "other", JSON.stringify(seq));
  assert.deepEqual(tokenize("\x1bb\x1b"), ["\x1bb", "\x1b"]);
  assert.equal(parseKey("\x1b").name, "esc");
  assert.equal(parseKey("\x1b[113;5u").name, "other", "Ctrl+q is not a command here");
  assert.equal(parseKey("\x1b[113;2u").char, "Q", "Shift is still a capital letter");
  const alt = reduce(
    { ...initialNav(), focus: "editor", editor: { text: "keep", cursor: 4, purpose: "criteria" } },
    parseKey("\x1bb"),
    env,
  );
  assert.deepEqual([alt.nav.focus, alt.nav.editor.text], ["editor", "keep"], "Alt+b does not cancel the editor");
});
test("editor undo: ⌃Z keeps typed text when there is nothing to undo, and leaves the field when there is", () => {
  const nothing = stubEnv(4, [4], () => 3, false);
  const some = stubEnv(4, [4], () => 3, true);
  const editing: Nav = {
    ...initialNav(),
    focus: "editor",
    editor: { text: "half written criteria", cursor: 4, purpose: "criteria" },
  };
  const typing: Nav = { ...initialNav(), focus: "picker", picker: { query: "claude", cursor: 0 } };
  for (const nav of [editing, typing, { ...initialNav(), focus: "confirm" as const }]) {
    const kept = reduce(nav, { name: "ctrl-z" }, nothing);
    assert.deepEqual([kept.effects, kept.nav], [[], nav], `nothing to undo in ${nav.focus}: state untouched`);
    const clicked = reduceMouse(nav, { button: "left", target: { t: "undo" } }, nothing);
    assert.deepEqual([clicked.effects, clicked.nav], [[], nav]);
    for (const r of [
      reduce(nav, { name: "ctrl-z" }, some),
      reduceMouse(nav, { button: "left", target: { t: "undo" } }, some),
    ])
      assert.deepEqual(
        [r.effects, r.nav.focus],
        [[{ type: "undo" }], "items"],
        `${nav.focus} is left when something is undone`,
      );
  }
  // on the lists, an empty history still reports "nothing to undo" through the effect
  assert.deepEqual(reduce(initialNav(), { name: "ctrl-z" }, nothing).effects, [{ type: "undo" }]);
});
test("editor: undo by footer click while the criteria editor is open cannot save text onto another tier; refused edits are not counted", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.beginHistory();
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => router.undoChange(),
      undoDepth: () => router.undoDepth(),
      apply: (c) => router.applyChange(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const screen = () => ui.render(100);
  const rankUp = () => {
    /* Rank row of the simple tier */ ui.handleInput("\r" + "\x1b[B".repeat(8) + "\x1b[C");
  };
  // simple is the lowest tier: moving it up swaps it with standard
  rankUp();
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["standard", "simple", "complex"],
  );
  assert.ok(screen().some((r) => r.includes("1 saved")));
  // ← on the same row now moves it back down (a real change), then ← again at the bottom is a no-op: not counted
  ui.handleInput("\x1b[D");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
  );
  ui.handleInput("\x1b[D\x1b[D\x1b[D");
  assert.equal(router.undoDepth(), 2, "two real changes in the history");
  assert.ok(
    screen().some((r) => r.includes("2 saved")),
    `refused edits are not counted:\n${screen().join("\n")}`,
  );
  // move simple up, open its Criteria editor (the tier now sits at index 1), then click undo in the footer
  ui.handleInput("\x1b[C"); // simple up again: [standard, simple, complex], cursor follows to index 1
  ui.handleInput("\x1b[A".repeat(7)); // Rank (item 8) → Criteria (item 1)
  ui.handleInput("\r");
  assert.match(screen()[0], /simple › Criteria/);
  ui.handleInput("XYZ");
  const rows = screen();
  const footer = rows.findIndex((r) => r.includes("↶ undo"));
  ui.handleMouse({ row: footer, col: rows[footer].indexOf("↶"), button: "left", action: "press" });
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
    "the move was undone",
  );
  assert.doesNotMatch(
    screen()[0],
    /Criteria/,
    "the editor was left, so Enter cannot save its text onto whichever tier is at that index now",
  );
  ui.handleInput("\r");
  assert.ok(
    router.cfg.tiers.every((x) => !x.criteria.includes("XYZ")),
    "no tier received the half-typed text",
  );
  router.endHistory();
});

test("config UI against the real router: random key and mouse storms keep the config valid, the widths right, and Esc working", () => {
  const file = process.env.OMP_AUTOROUTER_CONFIG!;
  const keys = [
    ...ALL_KEYS,
    "\r",
    "\r",
    "\r",
    "\x1b[C",
    "\x1b[C",
    "\x1b[D",
    "\x7f",
    "u",
    "y",
    "\x1b[B",
    "\x1b[B",
    "\x1b[A",
    "a",
    "b",
    "e",
    "w",
  ];
  for (let seed = 1; seed <= 40; seed++) {
    fs.writeFileSync(file, JSON.stringify({}));
    const m = mockHost(() => "simple");
    const router = new Autorouter(m.pi, { gateway: m.gateway });
    router.beginHistory();
    const rnd = lcg(seed * 104729);
    let closed = false;
    const rows = [14, 20, 30, 40][seed % 4];
    const ui = new ConfigUi(
      {
        cfg: () => router.cfg,
        catalog: () => m.ctx.models.list(),
        facade: () => m.ctx.models,
        currentKey: () => key(m.host.current) ?? "",
        judges: async () => (seed % 5 === 0 ? Promise.reject(new Error("down")) : [{ id: "typesafe/jev-1" }]),
        judgeStatus: () => ({}),
        undo: () => router.undoChange(),
        undoDepth: () => router.undoDepth(),
        apply: (c) => router.applyChange(c),
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const width = [24, 50, 64, 100][seed % 4];
    const trace: string[] = [];
    for (let i = 0; i < 120 && !closed; i++) {
      if (rnd() < 0.3) {
        const ev = {
          row: Math.floor(rnd() * (rows - 2)),
          col: Math.floor(rnd() * width),
          button: ["left", "left", "right", "wheel-up", "wheel-down"][Math.floor(rnd() * 5)],
          action: "press",
        };
        trace.push(JSON.stringify(ev));
        ui.handleMouse(ev);
      } else {
        const k = keys[Math.floor(rnd() * keys.length)];
        trace.push(JSON.stringify(k));
        ui.handleInput(k);
      }
      for (const line of ui.render(width))
        assert.ok(cellW(line) <= width, `row too wide at ${width} (seed ${seed}): ${line}`);
      // whatever happened, what is on disk is a valid config the router can use
      const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
      const loaded = loadConfig(file);
      assert.ok(
        loaded.config.tiers.length >= 2,
        `fewer than two tiers on disk (seed ${seed}): ${trace.slice(-6).join(" ")}`,
      );
      assert.ok(
        loaded.config.tiers.some((t) => t.name === loaded.config.routing.defaultTier),
        `defaultTier names no tier (seed ${seed})`,
      );
      assert.ok(!loaded.warnings.some((w) => w.fatal), `${loaded.warnings.map(warningText).join("|")} (seed ${seed})`);
      assert.deepEqual(
        router.cfg.tiers.map((t) => t.name),
        loaded.config.tiers.map((t) => t.name),
        "the router follows the file",
      );
      void onDisk;
    }
    for (let i = 0; i < 3 && !closed; i++) ui.handleInput("\x1b");
    assert.ok(closed, `Esc did not close the editor (seed ${seed}): ${trace.slice(-8).join(" ")}`);
    router.endHistory();
  }
});
test("BUN_BE_BUN does not leak into the gateway child", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-env-"));
  const script = path.join(dir, "gateway.sh");
  // The child reports what it sees. A shell script, so nothing re-injects the variable the way a Bun child would need.
  fs.writeFileSync(
    script,
    `#!/bin/sh
echo '{"ready":true}'
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\\([0-9]*\\).*/\\1/')
  printf '{"id":%s,"status":200,"body":{"bun":"%s"}}\\n' "$id" "\${BUN_BE_BUN-unset}"
done
`,
    { mode: 0o755 },
  );
  const before = process.env.BUN_BE_BUN;
  process.env.BUN_BE_BUN = "1";
  try {
    const gw = new StdioGateway([script]);
    const out = (await gw.request("/v1/models", undefined, { timeoutMs: 5000 })).body as { bun: string };
    assert.equal(
      out.bun,
      "unset",
      "the child must not inherit BUN_BE_BUN (it would turn the omp binary into the Bun CLI)",
    );
    gw.close();
  } finally {
    if (before === undefined) delete process.env.BUN_BE_BUN;
    else process.env.BUN_BE_BUN = before;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
test("prompt excerpts are redacted in the decision log and kept out of the session entry; the default gateway command is the omp binary", async () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ logging: { promptExcerpts: true, excerptChars: 300 } }),
  );
  fs.rmSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), { force: true });
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  await router.route(
    "rename foo to bar, DB_PASSWORD=hunter2hunter2 and Authorization: Bearer abc.def.ghi.jkl",
    m.ctx,
    "input",
  );
  const logged = fs.readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), "utf8");
  assert.match(
    logged,
    /"excerpt":"rename foo to bar, DB_PASSWORD=\[redacted\] and Authorization: Bearer \[redacted\]"/,
  );
  assert.ok(!logged.includes("hunter2hunter2") && !logged.includes("abc.def.ghi"));
  assert.ok(
    m.host.entries.length === 1 && !JSON.stringify(m.host.entries[0]).includes("excerpt"),
    "the session entry carries no prompt text",
  );
  const cmd = defaultGatewayCommand();
  assert.deepEqual(cmd.slice(1), ["auth-gateway", "stdio"]);
  assert.ok(cmd[0] === process.execPath || cmd[0] === "omp");
});
test("circuit breaker at the router level: after the cooldown the next switch is a trial that closes or reopens the circuit", async () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ circuitBreaker: { failureThreshold: 1, cooldownMs: 10_000 } }),
  );
  const m = mockHost(() => "simple");
  let clock = 1_000_000;
  const router = new Autorouter(m.pi, { gateway: m.gateway, now: () => clock });
  router.learning = emptyLearning();
  router.saveLearning();
  const route = (p: string) => router.route(p, m.ctx, "input");
  assert.equal((await route("rename the variable foo to bar in utils"))?.targetModelId, "local/qwen");
  router.onRetry("local/qwen", m.ctx); // one failure opens it (threshold 1)
  assert.equal(router.breaker.state("local/qwen"), "open");
  const away = await route("rename the variable bar to baz in helpers");
  assert.notEqual(away?.targetModelId, "local/qwen", "routed around the open circuit");
  clock += 10_000; // cooldown over: half-open
  assert.equal(router.breaker.state("local/qwen"), "half-open");
  const trial = await route("rename the variable baz to qux in config");
  assert.equal(trial?.targetModelId, "local/qwen", "the trial goes back to the model");
  router.onRetry("local/qwen", m.ctx); // the trial fails
  assert.equal(router.breaker.state("local/qwen"), "open", "a failed trial reopens the circuit with a fresh cooldown");
  clock += 9_999;
  assert.equal(router.breaker.state("local/qwen"), "open");
  clock += 1;
  const second = await route("rename the variable qux to foo in tests");
  assert.equal(second?.targetModelId, "local/qwen");
  router.onAgentEnd(
    [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
    "local/qwen",
    m.ctx,
  );
  assert.equal(router.breaker.snapshot().length, 0, "a clean trial turn closes the circuit and forgets the failures");
  assert.equal((await route("rename the variable foo to bar in docs"))?.targetModelId, "local/qwen");
});
test("parseCliValue: JSON when it parses, the raw text otherwise", () => {
  assert.deepEqual(
    [
      "0.6",
      "true",
      "null",
      '["a","b"]',
      '{"x":1}',
      '"quoted"',
      "auto",
      "@slow",
      "provider/model",
      "  7  ",
      "",
      "1e3",
      "nan",
    ].map(parseCliValue),
    [0.6, true, null, ["a", "b"], { x: 1 }, "quoted", "auto", "@slow", "provider/model", 7, "", 1000, "nan"],
  );
});

test("config UI: random key storms never throw, never overflow the width, and Esc always closes", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const cfg = deepMerge(structuredClone(DEFAULT_CONFIG), {}) as AutorouterConfig;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = lcg(seed * 7919);
    let closed = false;
    const ui = new ConfigUi(
      {
        cfg: () => cfg,
        catalog: () => CATALOG,
        facade: () => facade,
        currentKey: () => "local/qwen",
        judges: async () => [{ id: "typesafe/jev-1" }],
        judgeStatus: () => ({}),
        undo: () => undefined,
        undoDepth: () => 0,
        apply: (): ChangeResult => SAVED,
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows: 30 }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const width = [24, 50, 64, 100][seed % 4];
    for (let i = 0; i < 80 && !closed; i++) {
      if (rnd() < 0.3)
        ui.handleMouse({
          row: Math.floor(rnd() * 28),
          col: Math.floor(rnd() * 100),
          button: ["left", "right", "wheel-up", "wheel-down", "middle"][Math.floor(rnd() * 5)],
          action: rnd() < 0.8 ? "press" : "release",
        });
      else ui.handleInput(ALL_KEYS[Math.floor(rnd() * ALL_KEYS.length)] + (rnd() < 0.2 ? "x" : ""));
      for (const line of ui.render(width)) assert.ok(cellW(line) <= width, `row too wide at ${width} (seed ${seed})`);
    }
    for (let i = 0; i < 3 && !closed; i++) ui.handleInput("\x1b");
    assert.ok(closed, `editor did not close (seed ${seed})`);
  }
});

test("woven layout: status sits after model in the active preset, keeping its segments and options", () => {
  const presets = {
    default: {
      leftSegments: ["pi", "vim", "model", "mode", "path"],
      rightSegments: ["session_name"],
      segmentOptions: { model: { showThinkingLevel: true } },
    },
    minimal: { leftSegments: ["vim", "path", "git"], rightSegments: [] },
  };
  const user = {
    leftSegments: ["vim", "model"],
    rightSegments: ["cost"],
    segmentOptions: { path: { abbreviate: false } },
  };
  assert.deepEqual(wovenLayout("default", presets, user), {
    kind: "woven",
    layout: {
      leftSegments: ["pi", "vim", "model", "status", "mode", "path"],
      rightSegments: ["session_name"],
      segmentOptions: { model: { showThinkingLevel: true }, path: { abbreviate: false } },
    },
  });
  const left = (w: Weave) => (w.kind === "woven" ? w.layout.leftSegments : w.kind);
  assert.deepEqual(
    left(wovenLayout("minimal", presets, user)),
    ["vim", "path", "git", "status"],
    "no model segment: append",
  );
  assert.deepEqual(
    left(wovenLayout("custom", presets, user)),
    ["vim", "model", "status"],
    "custom uses the user's lists",
  );
  assert.equal(left(wovenLayout("custom", presets, { ...user, rightSegments: ["status"] })), "present");
  // A preset the table does not know is never rebuilt from the settings' lists (they are not the preset's).
  assert.equal(left(wovenLayout("nerd", presets, user)), "unknown");
  assert.equal(left(wovenLayout("default", {}, user)), "unknown");
});

test("judge scoring (opt-in): verdicts become rewards; insufficient shifts bias up a tier, adequate only decays the gate", async () => {
  fs.writeFileSync(
    process.env.OMP_AUTOROUTER_CONFIG!,
    JSON.stringify({ learning: { judgeScoring: true, minSamples: 0, lr: 0.5, autoPositiveWeight: 0 } }),
  );
  fs.rmSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), { force: true });
  const verdicts = ["insufficient", "adequate"];
  const gw = new FakeGateway((_p, body) => {
    const b = body as {
      questions: Record<string, unknown>;
      state: { current_task: string; recent_messages: Array<{ content: string }> };
    };
    assert.ok(b.questions.verdict && !b.questions.tier);
    assert.match(b.state.recent_messages[0].content, /the answer/);
    assert.ok(
      !b.state.recent_messages[0].content.includes("AKIAABCDEFGHIJKLMNOP"),
      "the answer is redacted before the judge sees it",
    );
    assert.ok(!b.state.current_task.includes("sk-abcdefghijklmnopqrstuv"), "prompt redacted");
    return {
      status: 200,
      body: { model: "jev", answers: { verdict: { type: "choice", choice: verdicts.shift(), confidence: 0.9 } } },
    };
  });
  const m = mockHost(() => "complex");
  // Classification uses the mock host's gateway; verdicts come from `gw` (same client, so route through one gateway).
  const router = new Autorouter(m.pi, {
    gateway: new FakeGateway((path, body) =>
      (body as { questions: Record<string, unknown> }).questions.verdict
        ? (gw.request(path, body) as never)
        : (m.gateway.request(path, body) as never),
    ),
  });
  router.learning = emptyLearning(); // learning.json persists across tests in the shared state dir
  router.saveLearning();
  const answer = [
    { role: "user", content: "x" },
    { role: "assistant", content: [{ type: "text", text: "the answer, using key AKIAABCDEFGHIJKLMNOP" }] },
  ];
  await router.route("design the sharding scheme sk-abcdefghijklmnopqrstuv", m.ctx, "input");
  const p1 = (router as unknown as { pending: never }).pending;
  router.onAgentEnd(answer); // fire-and-forget scoring starts here
  await flush();
  void p1;
  await router.route("design the replication scheme", m.ctx, "input");
  const p2 = (router as unknown as { pending: never }).pending;
  await router.judgeTurn(p2, answer);
  const outs = fs
    .readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((r) => r.kind === "outcome");
  assert.deepEqual(
    outs.filter((o) => o.source !== "turn_ok").map((o) => [o.source, o.reward]),
    [
      ["judge_insufficient", -0.5],
      ["judge_ok", 0.1],
    ],
  );
  assert.equal(router.learning.tiers.get("complex")!.negative, 1, "negative verdict recorded");
  assert.equal(
    router.learning.tiers.get("complex")!.bias,
    0,
    "insufficient on the top tier has no tier above to shift to",
  );
  const before = structuredClone(router.learning.tiers.get("complex")!);
  verdicts.push("adequate");
  await router.judgeTurn(p2, answer);
  assert.equal(router.learning.tiers.get("complex")!.bias, before.bias, "adequate never moves bias");
  // The same verdicts on a middle tier, where bias can move: directional, and adequate only lowers a gate.
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.2, gateLr: 0.1, judgeWeight: 0.5 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "standard", reward: -1, source: "explicit", ts: 0 }); // raises the standard gate
  const gate = s.tiers.get("standard")!.gate;
  const bias = s.tiers.get("standard")!.bias;
  assert.ok(gate > 0);
  applyReward(s, cfg, { tier: "standard", reward: 0.1, source: "judge_ok", ts: 0 });
  assert.equal(s.tiers.get("standard")!.bias, bias, "adequate leaves bias alone on a tier where it could move");
  assert.ok(s.tiers.get("standard")!.gate < gate, "and lowers the gate");
  assert.equal(
    Math.round((gate - s.tiers.get("standard")!.gate) * 1e9) / 1e9,
    Math.round(((cfg.learning.gateLr * 0.1) / 2) * 1e9) / 1e9,
  );
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_insufficient", ts: 0 });
  assert.ok(
    s.tiers.get("standard")!.bias < bias && s.tiers.get("complex")!.bias > 0,
    "insufficient moves bias from standard up to complex",
  );
  const gateAfter = s.tiers.get("standard")!.gate;
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_overkill", ts: 0 });
  assert.ok(s.tiers.get("simple")!.bias > 0, "overkill moves bias down to simple");
  assert.equal(s.tiers.get("standard")!.gate, gateAfter, "verdicts never raise a gate");
});
test("judge scoring is off by default: no judge call", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  await router.route("design the sharding scheme", m.ctx, "input");
  router.onAgentEnd([{ role: "assistant", content: "ok" }]);
  await flush();
  const asked = m.gateway.calls.map((c) => Object.keys((c.body as { questions: object }).questions)[0]);
  assert.deepEqual(asked, ["tier"], "only the routing classification; no verdict request");
});

test("switch targets must fit the live context and attachments", () => {
  const cfg = cfgWith({});
  const [, qwen, , , mid, top] = CATALOG;
  // 200K tokens in context: the 130K local models would force compaction → simple skips to a 1M-window model.
  const big = { contextTokens: 200_000, images: false };
  assert.equal(key(resolveTier(cfg.tiers[0], cfg, facade(), { index: 0, needs: big }).model), "cloud/mid-2");
  // Unknown window passes; an image turn skips text-only models.
  const withImages = [
    { ...qwen, input: ["text"] },
    { ...mid, input: ["text", "image"] },
    { ...top, input: ["text", "image"] },
  ];
  const imgCfg = cfgWith({
    tiers: [
      { name: "a", model: ["local/qwen", "cloud/mid-2"] },
      { name: "b", model: "auto" },
    ],
  });
  const r = resolveTier(
    imgCfg.tiers[0],
    imgCfg,
    { list: () => withImages, resolve: (s: string) => withImages.find((m) => key(m) === s) },
    { index: 0, needs: { contextTokens: 10, images: true } },
  );
  assert.equal(key(r.model), "cloud/mid-2");
  assert.deepEqual(r.tried.map(formatCandidate), ["local/qwen (no image input)", "cloud/mid-2"]);
  // Every known window is too small; only cloud/top (window unknown) remains, and it is reasoning-capable.
  const huge = resolveTier(cfg.tiers[2], cfg, facade(), {
    index: 2,
    needs: { contextTokens: 5_000_000, images: false },
  });
  assert.equal(key(huge.model), "cloud/top");
  const sized = CATALOG.map((m) => ({ ...m, contextWindow: m.contextWindow ?? 200_000 }));
  assert.equal(
    resolveTier(cfg.tiers[2], cfg, facade(sized), { index: 2, needs: { contextTokens: 5_000_000, images: false } })
      .model,
    undefined,
  );
});
test("the model the session is on never fails the context check (staying forces no compaction)", () => {
  const cfg = cfgWith({});
  // 110K tokens > 75% of qwen's 130K window, but the session is already on local/qwen.
  const needs = { contextTokens: 110_000, images: false, currentKey: "local/qwen" };
  assert.equal(key(resolveTier(cfg.tiers[0], cfg, facade(), { index: 0, needs }).model), "local/qwen");
  // Image check still applies to the current model.
  const textOnly = CATALOG.map((m) => (m.id === "qwen" ? { ...m, input: ["text"] } : m));
  assert.notEqual(
    key(resolveTier(cfg.tiers[0], cfg, facade(textOnly), { index: 0, needs: { ...needs, images: true } }).model),
    "local/qwen",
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
const LOGGED_DECISION = {
  v: 1,
  kind: "decision",
  id: "mabc-1",
  ts: 1_700_000_000_000,
  sessionId: "s",
  trigger: "input",
  promptHash: "0123456789abcdef",
  evaluator: "omp",
  evaluatorModel: "jev-1",
  classified: "simple",
  confidence: 0.9,
  probabilities: { simple: 0.9, standard: 0.05, complex: 0.05 },
  bias: { simple: 0, standard: 0, complex: 0 },
  gates: { simple: 0, standard: 0, complex: 0 },
  selectedTier: "simple",
  action: "switch",
  reason: "classified",
  targetSpec: "auto",
  targetModelId: "local/qwen",
  latencyMs: 12,
  contextTokens: 100,
  rubric: 1,
};
const LOGGED_OUTCOME = {
  v: 1,
  kind: "outcome",
  id: "mabc-1",
  ts: 1_700_000_000_500,
  tier: "simple",
  reward: -1,
  source: "explicit",
};
test("log reading: a record is what its parser checked; a line that does not fit is left out", () => {
  // What is written is read back the same (undefined optional fields are not written).
  const written = (r: unknown): unknown => JSON.parse(JSON.stringify(r));
  assert.deepEqual(written(parseLogRecord(LOGGED_DECISION)), LOGGED_DECISION);
  assert.deepEqual(written(parseLogRecord(LOGGED_OUTCOME)), LOGGED_OUTCOME);
  const full = {
    ...LOGGED_DECISION,
    excerpt: "rename foo",
    tried: ["@smol (context)", "auto"],
    thinking: "high",
    dryRun: true,
    wouldSwitch: false,
    circuit: ["cloud/mid-2"],
  };
  assert.deepEqual(written(parseLogRecord(full)), full);
  assert.deepEqual(written(parseLogRecord({ ...LOGGED_OUTCOME, note: "a→b" })), { ...LOGGED_OUTCOME, note: "a→b" });

  // The earliest builds wrote neither evaluatorModel nor contextTokens.
  const { evaluatorModel: _m, contextTokens: _c, ...early } = LOGGED_DECISION;
  const old = parseLogRecord(early);
  assert.deepEqual(
    [old?.kind === "decision" && old.evaluatorModel, old?.kind === "decision" && old.contextTokens],
    [null, 0],
  );

  // A reason this version does not know is kept (the reports show it as it is); an optional field
  // that does not fit is dropped and the record kept.
  const foreign = parseLogRecord({
    ...LOGGED_DECISION,
    reason: "teleported",
    tried: "auto",
    thinking: 5,
    circuit: [1],
  });
  assert.deepEqual(written(foreign), { ...LOGGED_DECISION, reason: "teleported" });

  const { gates: _g, ...noGates } = LOGGED_DECISION;
  for (const bad of [
    { ...LOGGED_DECISION, v: 2 },
    { ...LOGGED_DECISION, kind: "note" },
    { ...LOGGED_DECISION, id: "" },
    { ...LOGGED_DECISION, ts: "1700000000000" },
    { ...LOGGED_DECISION, confidence: "high" },
    { ...LOGGED_DECISION, bias: { simple: "0" } },
    { ...LOGGED_DECISION, probabilities: [0.9] },
    { ...LOGGED_DECISION, action: "jump" },
    { ...LOGGED_DECISION, reason: 5 },
    { ...LOGGED_DECISION, evaluator: "oracle" },
    noGates,
    { ...LOGGED_OUTCOME, reward: null },
    { ...LOGGED_OUTCOME, source: "teleport" },
    { ...LOGGED_OUTCOME, tier: 5 },
    {},
  ])
    assert.equal(parseLogRecord(bad), undefined, JSON.stringify(bad).slice(0, 80));

  assert.deepEqual(parseCorpusItem({ prompt: "fix it", expected: "simple", tags: ["a"] }), {
    prompt: "fix it",
    expected: "simple",
    tags: ["a"],
  });
  assert.deepEqual(written(parseCorpusItem({ prompt: "fix it", expected: 5, tags: "a" })), { prompt: "fix it" });
  for (const bad of [{ prompt: "" }, { prompt: "  " }, { prompt: 5 }, { expected: "simple" }])
    assert.equal(parseCorpusItem(bad), undefined);
});
test("a decision log with lines from elsewhere: the reports and the rebuild use the lines that fit", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  const router = new Autorouter(mockHost(() => "simple").pi, {
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  fs.writeFileSync(
    path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"),
    [
      LOGGED_DECISION,
      { ...LOGGED_DECISION, id: "v2-format", v: 2, shape: "different" },
      { ...LOGGED_DECISION, id: "no-confidence", confidence: "high" },
      LOGGED_OUTCOME,
      { ...LOGGED_OUTCOME, reward: "very bad" },
      { ...LOGGED_OUTCOME, source: "teleport" },
      { kind: "outcome" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  const log = plainRows(router.logView(10));
  assert.match(log, /Recent decisions \(1\)/);
  assert.match(log, /mabc-1/);
  assert.doesNotMatch(log, /v2-format|no-confidence/);
  assert.match(plainRows(router.learnCommand(["rebuild"])), /rebuilt from 1 outcomes/);
  assert.deepEqual([router.learning.tiers.get("simple")!.n, router.learning.tiers.get("simple")!.negative], [1, 1]);
  assert.match(plainRows(router.explainView("mabc")), /mabc-1/);
});
test("learning file: two routers sharing a state directory do not erase each other's updates", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  const a = new Autorouter(mockHost(() => "complex").pi, {
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  a.learning = emptyLearning();
  a.saveLearning();
  // B loads the (empty) state now and keeps it in memory, like a second omp process started earlier.
  const b = new Autorouter(mockHost(() => "simple").pi, {
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  for (let i = 0; i < 5; i++) a.reward({ id: `a${i}`, tier: "complex", reward: -1, source: "explicit" });
  const afterA = structuredClone(a.learning.tiers.get("complex")!);
  assert.equal(afterA.n, 5);
  b.reward({ id: "b0", tier: "simple", reward: 0.1, source: "turn_ok" }); // one clean turn in the other process
  const disk = parseLearning(
    JSON.parse(fs.readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "learning.json"), "utf8")),
  );
  assert.deepEqual(disk.tiers.get("complex"), afterA, "A's five ratings survive B's write");
  assert.equal(disk.tiers.get("simple")!.n, 1);
  assert.deepEqual(b.learning.tiers.get("complex"), afterA, "B picked up A's state when it wrote");
  a.reward({ id: "a5", tier: "standard", reward: 1, source: "explicit" });
  assert.equal(a.learning.tiers.get("simple")!.n, 1, "and A picks up B's");
  // reset and rebuild go through the same path
  b.learnCommand(["reset"]);
  a.reward({ id: "a6", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(a.learning.tiers.get("complex")!.n, 1, "a reset in one process is not undone by the other's stale copy");
  assert.equal(
    fs.existsSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "learning.json.lock")),
    false,
    "the lock is released",
  );
});
test("store.update: serialises writers across processes; a stale lock is taken over, a held one is waited for then bypassed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-lock-"));
  const script = path.join(dir, "bump.ts");
  fs.writeFileSync(
    script,
    `import { Store } from ${JSON.stringify(new URL("../src/infra/store.ts", import.meta.url).pathname)};\nconst s = new Store(process.argv[2]);\nfor (let i = 0; i < 40; i++) s.update("counter.json", (c) => ({ n: ((c as { n?: number } | undefined)?.n ?? 0) + 1 }), (c) => c);\n`,
  );
  const exits = [0, 1, 2].map(() => {
    const { promise, resolve } = Promise.withResolvers<number | null>();
    spawn(process.execPath, [script, dir], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "ignore" }).on(
      "exit",
      resolve,
    );
    return promise;
  });
  assert.deepEqual(await Promise.all(exits), [0, 0, 0]);
  const store = new Store(dir);
  assert.deepEqual(store.readJson("counter.json"), { n: 120 }, "no increment was lost");
  assert.equal(fs.existsSync(path.join(dir, "counter.json.lock")), false);
  // a lock left by a dead process (old mtime) is taken over and removed
  const lock = path.join(dir, "counter.json.lock");
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.deepEqual(
    store.update(
      "counter.json",
      (c) => ({ n: (c as { n: number }).n + 1 }),
      (c) => c,
    ),
    { n: 121 },
  );
  assert.equal(fs.existsSync(lock), false);
  // a live foreign lock: the update still completes (bounded wait) and does not remove a lock it does not hold
  fs.writeFileSync(lock, "");
  const started = Date.now();
  assert.deepEqual(
    store.update(
      "counter.json",
      (c) => ({ n: (c as { n: number }).n + 1 }),
      (c) => c,
    ),
    { n: 122 },
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 300 && waited < 3000, `waited ${waited}ms`);
  assert.equal(fs.existsSync(lock), true);
  // an update that throws leaves the document and releases the lock
  fs.unlinkSync(lock);
  assert.throws(
    () =>
      store.update(
        "counter.json",
        () => {
          throw new Error("boom");
        },
        () => null,
      ),
    /boom/,
  );
  assert.deepEqual(store.readJson("counter.json"), { n: 122 });
  assert.equal(fs.existsSync(lock), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("undo puts back only the stats the change moved; renaming a tier to its own name keeps them", () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({ learning: { minSamples: 0 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  router.learning = emptyLearning();
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.learning.tiers.set("simple", { bias: -0.3, gate: 0, n: 2, rewardSum: 2, positive: 2, negative: 0 });
  router.saveLearning();
  router.beginHistory();
  assert.deepEqual(
    router.applyChange({ kind: "renameTier", index: 1, name: "standard" }),
    { status: "unchanged" },
    "same name: nothing to do",
  );
  assert.equal(router.learning.tiers.get("standard")?.n, 4, "and the stats are still there");
  assert.equal(router.undoDepth(), 0);
  router.applyChange({ kind: "renameTier", index: 1, name: "medium" });
  router.reward({ id: "d1", tier: "medium", reward: 1, source: "explicit" }); // learned after the rename
  router.reward({ id: "d2", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(router.learning.tiers.get("medium")!.n, 5);
  assert.equal(router.undoChange(), "rename standard → medium");
  assert.equal(
    router.learning.tiers.get("standard")?.n,
    5,
    "the rating given under the new name is kept under the old one",
  );
  assert.equal(router.learning.tiers.get("medium"), undefined);
  assert.equal(router.learning.tiers.get("complex")!.n, 1, "what other tiers learned meanwhile is not rolled back");
  router.applyChange({ kind: "deleteTier", index: 0 });
  assert.equal(router.learning.tiers.get("simple"), undefined);
  router.reward({ id: "d3", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(router.undoChange(), "delete tier simple");
  assert.deepEqual(router.learning.tiers.get("simple"), {
    bias: -0.3,
    gate: 0,
    n: 2,
    rewardSum: 2,
    positive: 2,
    negative: 0,
  });
  assert.equal(router.learning.tiers.get("complex")!.n, 2);
  assert.deepEqual(
    parseLearning(JSON.parse(fs.readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "learning.json"), "utf8")))
      .tiers,
    router.learning.tiers,
    "disk matches memory",
  );
  router.endHistory();
});
test("judge verdicts are directional and cannot ratchet gates", () => {
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.1, gateLr: 0.1, judgeWeight: 0.5 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_insufficient", ts: 0 });
  assert.ok(s.tiers.get("standard")!.bias < 0 && s.tiers.get("complex")!.bias > 0, "insufficient shifts up");
  assert.equal(s.tiers.get("simple")?.bias ?? 0, 0);
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_overkill", ts: 0 });
  assert.ok(s.tiers.get("simple")!.bias > 0, "overkill shifts down");
  // Mixed verdicts, many times: gates stay bounded, bias stays bounded and zero-sum.
  const mix = ["judge_insufficient", "judge_overkill", "judge_ok", "judge_ok", "judge_ok"] as const;
  for (let i = 0; i < 2000; i++) {
    const tier = TIERS[i % 3];
    const src = mix[i % 5];
    applyReward(s, cfg, { tier, reward: src === "judge_ok" ? 0.1 : -0.5, source: src, ts: 0 });
  }
  const p = tierParams(s, cfg);
  for (const t of TIERS)
    assert.ok(
      p.gates[t] === 0 && Math.abs(p.bias[t]) <= cfg.learning.maxBias,
      `${t} gate ${p.gates[t]} bias ${p.bias[t]}`,
    );
  // An explicit negative still raises the gate; judge_ok then decays it.
  applyReward(s, cfg, { tier: "simple", reward: -1, source: "explicit", ts: 0 });
  const raised = s.tiers.get("simple")!.gate;
  assert.ok(raised > 0);
  applyReward(s, cfg, { tier: "simple", reward: 0.1, source: "judge_ok", ts: 0 });
  assert.ok(s.tiers.get("simple")!.gate < raised);
});
test("steer typed while streaming is not routed when its batch is dequeued", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { gateway: m.gateway });
  const busy = { ...(m.ctx as object), isIdle: () => false } as unknown as ExtensionContext;
  await m.handlers.input({ text: "also handle the deadlock case", source: "interactive" }, busy);
  // Dequeued later, possibly joined with another queued message.
  await m.handlers.before_agent_start(
    { reason: "prompt", prompt: "first note\n\nalso handle the deadlock case" },
    busy,
  );
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(m.gateway.calls.length, 0, "not even classified");
  // A later ordinary prompt still routes.
  await m.handlers.before_agent_start({ reason: "prompt", prompt: "investigate the deadlock" }, m.ctx);
  assert.equal(m.host.setModelCalls.length, 1);
});
test("session change drops pending outcome: no bogus override penalty", async () => {
  fs.writeFileSync(process.env.OMP_AUTOROUTER_CONFIG!, JSON.stringify({}));
  fs.rmSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), { force: true });
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { gateway: m.gateway });
  await router.route("design the sharding scheme", m.ctx, "input");
  // /new or resume onto a session whose model differs.
  m.host.current = { provider: "p", id: "other-session-model" };
  const other = {
    ...(m.ctx as object),
    sessionManager: { getBranch: () => [], getSessionId: () => "sess-2" },
  } as unknown as ExtensionContext;
  await router.route("design the replication scheme", other, "input");
  const log = fs.readFileSync(path.join(process.env.OMP_AUTOROUTER_STATE!, "decisions.jsonl"), "utf8");
  assert.ok(!log.includes('"source":"override"'), log);
});

export async function run(): Promise<{ passed: number; failed: number; output: string }> {
  const out: string[] = [];
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      out.push(`ok   ${name}`);
    } catch (err) {
      failed++;
      const trace = err instanceof Error ? (err.stack ?? err.message) : String(err);
      out.push(`FAIL ${name}\n     ${trace.split("\n").slice(0, 14).join("\n     ")}`);
    }
  }
  out.push(`\n${passed} passed, ${failed} failed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  return { passed, failed, output: out.join("\n") };
}

if (import.meta.main) {
  const r = await run();
  console.log(r.output);
  process.exit(r.failed ? 1 : 0);
}
