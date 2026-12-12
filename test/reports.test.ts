import { test } from "bun:test";
import { cellW, defined } from "./helpers.ts";
import * as assert from "node:assert/strict";
import type { Weave } from "../src/view/statusbar.ts";
import type { StatusView } from "../src/view/statusview.ts";
import { renderStatusPlain, renderStatusRows } from "../src/view/statusview.ts";
import { plainRows, renderRows } from "../src/view/report.ts";
import { helpRows, logRows, modelsRows, tierRows } from "../src/view/reports.ts";
import { renderChip, wovenLayout } from "../src/view/statusbar.ts";
import { cells, litCells, meter } from "../src/view/report.ts";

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
  const [first, second] = [defined(rows[0], "the first row"), defined(rows[1], "the second row")];
  assert.ok(first.includes("p/模型模型"), first);
  const column = (row: string, word: string) => cells(row.slice(0, row.indexOf(word)));
  assert.equal(column(first, "low"), column(second, "high"));
  // Prices share one cell format wherever they are shown.
  assert.ok(first.includes("$3/Mtok") && second.includes("$3/Mtok"));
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
