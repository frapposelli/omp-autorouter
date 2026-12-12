import { test } from "bun:test";
import { CATALOG, cfgWith, defined, facade, key } from "./helpers.ts";
import type { AutorouterConfig } from "../src/domain/config.ts";
import * as assert from "node:assert/strict";
import { validateConfig } from "../src/domain/config.ts";
import { CircuitBreaker } from "../src/domain/breaker.ts";
import { formatCandidate } from "../src/domain/codes.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { buildPool, effectiveThinking, resolveTier, sizeHint } from "../src/domain/models.ts";

const tierAt = (cfg: AutorouterConfig, i: number) => defined(cfg.tiers[i], `tier ${i}`);
const catalogAt = (i: number) => defined(CATALOG[i], `catalog model ${i}`);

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
test("explicit candidate lists fall back past unresolvable or unauthenticated models", () => {
  const cfg = cfgWith({
    tiers: [
      { name: "a", model: ["@missing", "cloud/mid-1", "cloud/top"] },
      { name: "b", model: ["@fast"] },
    ],
  });
  // mid-1 resolves but is not in the authenticated list → skipped.
  const authed = CATALOG.filter((m) => m.id !== "mid-1");
  const r = resolveTier(tierAt(cfg, 0), cfg, facade(authed), { index: 0 });
  assert.equal(key(r.model), "cloud/top");
  assert.deepEqual(r.tried.map(formatCandidate), ["@missing (unavailable)", "cloud/mid-1 (unavailable)", "cloud/top"]);
  assert.equal(
    key(resolveTier(tierAt(cfg, 1), cfg, facade(CATALOG, { "@fast": catalogAt(1) }), { index: 1 }).model),
    "local/qwen",
  );
  assert.equal(resolveTier(tierAt(cfg, 1), cfg, facade(), { index: 1 }).via, "unresolved");
});
test("thinking is clamped to each model's supported efforts", () => {
  const [qwen, gguf, mid, top, plain] = [1, 2, 4, 5, 6].map(catalogAt);
  assert.ok(qwen && gguf && mid && top && plain);
  assert.equal(effectiveThinking("off", qwen), "low", "requiresEffort");
  assert.equal(effectiveThinking("high", qwen), "xhigh", "nearest, ties up");
  assert.equal(effectiveThinking("max", mid), "high");
  assert.equal(effectiveThinking("off", top), "off");
  assert.equal(effectiveThinking("high", plain), "default", "non-reasoning");
  assert.equal(effectiveThinking("medium", gguf), "medium", "no effort metadata");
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
  assert.equal(b.snapshot()[0]?.retryInMs, 1);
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
  const cfg = validateConfig({}).config;
  const base = cfg.tiers.map((t, i) => key(resolveTier(t, cfg, facade(), { index: i }).model));
  const second = base[1];
  assert.ok(second);
  const blocked = new Set([second]);
  const after = cfg.tiers.map((t, i) => key(resolveTier(t, cfg, facade(), { index: i, blocked }).model));
  assert.equal(after[0], base[0]);
  assert.equal(after[2], base[2], "other tiers keep their models");
  assert.notEqual(after[1], base[1]);
  assert.ok(after[1], "the tier still resolves, to the nearest pool model");
  const pinned = { ...tierAt(cfg, 1), model: ["cloud/mid-2", "local/qwen"] };
  const r = resolveTier(pinned, cfg, facade(), { index: 1, blocked: new Set(["cloud/mid-2"]) });
  assert.equal(key(r.model), "local/qwen");
  assert.deepEqual(r.tried.map(formatCandidate), ["cloud/mid-2 (circuit open)", "local/qwen"]);
  assert.equal(
    resolveTier(pinned, cfg, facade(), { index: 1, blocked: new Set(["cloud/mid-2", "local/qwen"]) }).model,
    undefined,
  );
});
test("switch targets must fit the live context and attachments", () => {
  const cfg = cfgWith({});
  const [qwen, mid, top] = [1, 4, 5].map(catalogAt);
  assert.ok(qwen && mid && top);
  // 200K tokens in context: the 130K local models would force compaction → simple skips to a 1M-window model.
  const big = { contextTokens: 200_000, images: false };
  assert.equal(key(resolveTier(tierAt(cfg, 0), cfg, facade(), { index: 0, needs: big }).model), "cloud/mid-2");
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
    tierAt(imgCfg, 0),
    imgCfg,
    { list: () => withImages, resolve: (s: string) => withImages.find((m) => key(m) === s) },
    { index: 0, needs: { contextTokens: 10, images: true } },
  );
  assert.equal(key(r.model), "cloud/mid-2");
  assert.deepEqual(r.tried.map(formatCandidate), ["local/qwen (no image input)", "cloud/mid-2"]);
  // Every known window is too small; only cloud/top (window unknown) remains, and it is reasoning-capable.
  const huge = resolveTier(tierAt(cfg, 2), cfg, facade(), {
    index: 2,
    needs: { contextTokens: 5_000_000, images: false },
  });
  assert.equal(key(huge.model), "cloud/top");
  const sized = CATALOG.map((m) => ({ ...m, contextWindow: m.contextWindow ?? 200_000 }));
  assert.equal(
    resolveTier(tierAt(cfg, 2), cfg, facade(sized), { index: 2, needs: { contextTokens: 5_000_000, images: false } })
      .model,
    undefined,
  );
});
test("the model the session is on never fails the context check (staying forces no compaction)", () => {
  const cfg = cfgWith({});
  // 110K tokens > 75% of qwen's 130K window, but the session is already on local/qwen.
  const needs = { contextTokens: 110_000, images: false, currentKey: "local/qwen" };
  assert.equal(key(resolveTier(tierAt(cfg, 0), cfg, facade(), { index: 0, needs }).model), "local/qwen");
  // Image check still applies to the current model.
  const textOnly = CATALOG.map((m) => (m.id === "qwen" ? { ...m, input: ["text"] } : m));
  assert.notEqual(
    key(resolveTier(tierAt(cfg, 0), cfg, facade(textOnly), { index: 0, needs: { ...needs, images: true } }).model),
    "local/qwen",
  );
});
