// Backtesting: replay logged decisions under the current config + learned params (offline),
// re-classify logged excerpts (live), or score a labeled corpus (accuracy + confusion matrix).
// Pure module: classifier is injected.

import type { AutorouterConfig } from "./config.ts";
import type { TierParams } from "./policy.ts";
import { select } from "./policy.ts";
import { buildState } from "./state.ts";
import type { Classification, CorpusItem, DecisionRecord, OutcomeRecord, SystemOneState } from "./types.ts";

export type Classify = (state: SystemOneState) => Promise<Classification>;

export interface OfflineReport {
  total: number;
  replayable: number;
  agree: number;
  changed: Array<{ id: string; ts: number; from: string | null; to: string | null; reward?: number }>;
  before: Record<string, number>;
  after: Record<string, number>;
  /** Decisions with a negative outcome that would now route differently (likely fixes). */
  negativeChanged: number;
  negativeTotal: number;
  /** Decisions with a positive outcome that would now route differently (regression risk). */
  positiveChanged: number;
  positiveTotal: number;
}

function key(t: string | null): string {
  return t ?? "(keep)";
}

/**
 * Count tables are keyed by text read from files (log entries, corpus labels), so every access is to
 * an own property: a key such as `__proto__` or `constructor` is counted like any other and can never
 * reach Object.prototype.
 */
function setOwn<T>(m: Record<string, T>, k: string, v: T): T {
  Object.defineProperty(m, k, { value: v, writable: true, enumerable: true, configurable: true });
  return v;
}

function bump(m: Record<string, number>, k: string): void {
  setOwn(m, k, (Object.hasOwn(m, k) ? m[k] : 0) + 1);
}

/** Net reward per decision id (sum of all its outcomes). */
export function rewardsById(outcomes: readonly OutcomeRecord[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const o of outcomes) m.set(o.id, (m.get(o.id) ?? 0) + o.reward);
  return m;
}

export function offlineBacktest(
  decisions: readonly DecisionRecord[],
  outcomes: readonly OutcomeRecord[],
  cfg: AutorouterConfig,
  params: TierParams,
): OfflineReport {
  const tiers = new Set(cfg.tiers.map((t) => t.name));
  const rewards = rewardsById(outcomes);
  const rep: OfflineReport = {
    total: decisions.length,
    replayable: 0,
    agree: 0,
    changed: [],
    before: {},
    after: {},
    negativeChanged: 0,
    negativeTotal: 0,
    positiveChanged: 0,
    positiveTotal: 0,
  };
  for (const d of decisions) {
    // Only decisions the classifier actually answered, with a choice the current tier set knows.
    if (d.classified === null || d.confidence === null || !tiers.has(d.classified)) continue;
    if (d.probabilities && !Object.keys(d.probabilities).every((t) => tiers.has(t))) continue;
    rep.replayable++;
    const was = d.reason === "explore" ? d.classified : d.selectedTier;
    const now = select(
      { choice: d.classified, confidence: d.confidence, probabilities: d.probabilities },
      cfg,
      params,
      Math.random,
      false,
    ).tier;
    bump(rep.before, key(was));
    bump(rep.after, key(now));
    const r = rewards.get(d.id);
    const changed = was !== now;
    if (r !== undefined && r < 0) {
      rep.negativeTotal++;
      if (changed) rep.negativeChanged++;
    } else if (r !== undefined && r > 0) {
      rep.positiveTotal++;
      if (changed) rep.positiveChanged++;
    }
    if (changed) rep.changed.push({ id: d.id, ts: d.ts, from: was, to: now, reward: r });
    else rep.agree++;
  }
  return rep;
}

async function pool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface LiveReport {
  attempted: number;
  ok: number;
  errors: number;
  agree: number;
  confusion: Record<string, Record<string, number>>;
  latencies: number[];
  errorSamples: string[];
}

export interface CorpusReport extends LiveReport {
  labeled: number;
  /** Items whose `expected` is not a configured tier; scored as unlabeled. */
  unknownLabels: number;
  distribution: Record<string, number>;
}

function emptyLive(): LiveReport {
  return { attempted: 0, ok: 0, errors: 0, agree: 0, confusion: {}, latencies: [], errorSamples: [] };
}

function record(rep: LiveReport, expected: string, got: string, latencyMs: number): void {
  rep.ok++;
  rep.latencies.push(latencyMs);
  if (expected === got) rep.agree++;
  bump(Object.hasOwn(rep.confusion, expected) ? rep.confusion[expected] : setOwn(rep.confusion, expected, {}), got);
}

/** Re-classify logged prompt excerpts; compares against the originally classified tier. */
export async function liveBacktest(
  decisions: readonly DecisionRecord[],
  cfg: AutorouterConfig,
  classify: Classify,
): Promise<LiveReport> {
  const items = decisions.filter((d) => d.excerpt && d.classified).slice(-cfg.backtest.maxLive);
  const rep = emptyLive();
  rep.attempted = items.length;
  await pool(items, cfg.backtest.concurrency, async (d) => {
    try {
      const state = buildState({
        prompt: d.excerpt ?? "",
        historyMessages: 0,
        stateChars: cfg.evaluator.omp.stateChars,
      });
      const c = await classify(state);
      record(rep, d.classified ?? "?", c.choice, c.latencyMs);
    } catch (err) {
      rep.errors++;
      if (rep.errorSamples.length < 5) rep.errorSamples.push((err as Error)?.message ?? String(err));
    }
  });
  return rep;
}

/**
 * Score a labeled corpus; unlabeled items only contribute to the distribution/latency. A label that is
 * not a configured tier cannot be scored: the item counts as unlabeled and is reported in `unknownLabels`.
 */
export async function corpusBacktest(
  items: readonly CorpusItem[],
  cfg: AutorouterConfig,
  classify: Classify,
): Promise<CorpusReport> {
  const rep: CorpusReport = { ...emptyLive(), labeled: 0, unknownLabels: 0, distribution: {} };
  const tiers = new Set(cfg.tiers.map((t) => t.name));
  const usable = items.filter((i) => typeof i?.prompt === "string" && i.prompt.trim()).slice(0, cfg.backtest.maxLive);
  rep.attempted = usable.length;
  const stateChars = cfg.evaluator.omp.stateChars;
  await pool(usable, cfg.backtest.concurrency, async (item) => {
    try {
      const c = await classify(buildState({ prompt: item.prompt, historyMessages: 0, stateChars }));
      bump(rep.distribution, c.choice);
      if (typeof item.expected === "string" && tiers.has(item.expected)) {
        rep.labeled++;
        record(rep, item.expected, c.choice, c.latencyMs);
      } else {
        if (item.expected !== undefined && item.expected !== null && item.expected !== "") rep.unknownLabels++;
        rep.ok++;
        rep.latencies.push(c.latencyMs);
      }
    } catch (err) {
      rep.errors++;
      if (rep.errorSamples.length < 5) rep.errorSamples.push((err as Error)?.message ?? String(err));
    }
  });
  return rep;
}

export function percentile(xs: readonly number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function pct(n: number, d: number): string {
  return d ? `${((100 * n) / d).toFixed(1)}%` : "n/a";
}

export function renderOffline(r: OfflineReport, cfg: AutorouterConfig): string {
  const names = [...cfg.tiers.map((t) => t.name), "(keep)"];
  const lines = [
    "## Offline replay (current config + learned params)",
    "",
    `Decisions: ${r.total}, replayable: ${r.replayable}, unchanged: ${r.agree} (${pct(r.agree, r.replayable)})`,
    `Negative-outcome decisions now routed differently: ${r.negativeChanged}/${r.negativeTotal}`,
    `Positive-outcome decisions now routed differently: ${r.positiveChanged}/${r.positiveTotal}`,
    "",
    "| tier | before | after |",
    "|---|---|---|",
    ...names.map((n) => `| ${n} | ${r.before[n] ?? 0} | ${r.after[n] ?? 0} |`),
  ];
  if (r.changed.length) {
    lines.push(
      "",
      "### Changed decisions (newest 50)",
      "",
      "| id | time | from | to | reward |",
      "|---|---|---|---|---|",
    );
    for (const c of r.changed.slice(-50))
      lines.push(`| ${c.id} | ${new Date(c.ts).toISOString()} | ${key(c.from)} | ${key(c.to)} | ${c.reward ?? ""} |`);
  }
  return lines.join("\n");
}

export function renderLive(title: string, r: LiveReport, tiers: readonly string[], denominator = r.ok): string {
  const lines = [
    `## ${title}`,
    "",
    `Attempted: ${r.attempted}, ok: ${r.ok}, errors: ${r.errors}`,
    `Agreement: ${r.agree}/${denominator} (${pct(r.agree, denominator)})`,
    `Latency p50 ${percentile(r.latencies, 50)}ms, p95 ${percentile(r.latencies, 95)}ms`,
  ];
  const rows = Object.keys(r.confusion);
  if (rows.length) {
    lines.push(
      "",
      "Confusion (rows = expected, cols = classified):",
      "",
      `| expected \\ got | ${tiers.join(" | ")} |`,
      `|---|${tiers.map(() => "---").join("|")}|`,
    );
    for (const e of rows) lines.push(`| ${e} | ${tiers.map((t) => r.confusion[e][t] ?? 0).join(" | ")} |`);
  }
  if (r.errorSamples.length) lines.push("", "Errors:", ...r.errorSamples.map((e) => `- ${e}`));
  return lines.join("\n");
}
