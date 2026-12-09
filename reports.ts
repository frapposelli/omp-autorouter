// Row builders for every `/router` subcommand. Pure data in, rows out (see report.ts).

import type { LiveReport, OfflineReport } from "./backtest.ts";
import { percentile } from "./backtest.ts";
import type { Row } from "./report.ts";
import { BLANK, biasSeg, kv, meter, outcome, seg, title, tierToken } from "./report.ts";

export interface TierView {
  name: string;
  rank: number;
  candidates: string[];
  /** provider/id the tier resolves to now; absent when nothing matches. */
  model?: string;
  thinking: string;
  /** Blended USD per 1M tokens (input + output). */
  price?: number;
  bias: number;
  gate: number;
  n: number;
  positive: number;
  negative: number;
}

const toneOf = (t: TierView, count: number) => tierToken(t.rank, count);

/** One row per tier: resolved model, thinking, price and (optionally) learned bias/gate. */
export function tierRows(tiers: readonly TierView[], learning: boolean): Row[] {
  const nameW = Math.max(...tiers.map((t) => t.name.length));
  const modelW = Math.min(44, Math.max(...tiers.map((t) => (t.model ?? "UNRESOLVED").length)));
  return tiers.map((t) => {
    const tone = toneOf(t, tiers.length);
    const row: Row = [seg("  "), seg("◈ ", tone), seg(t.name.padEnd(nameW), tone), seg("  ")];
    if (t.model) {
      const shown = t.model.length > modelW ? `${t.model.slice(0, modelW - 1)}…` : t.model;
      row.push(seg(shown.padEnd(modelW)), seg(`  ${t.thinking.padEnd(6)}`, "muted"));
      row.push(t.price === undefined || t.price === 0 ? seg("  free      ", "success") : seg(`  $${t.price}/Mtok`.padEnd(12), "muted"));
    } else {
      row.push(seg("UNRESOLVED".padEnd(modelW), "error"), seg(`  [${t.candidates.join(", ")}]`, "dim"));
    }
    if (learning) {
      row.push(seg("  bias ", "dim"), biasSeg(t.bias), seg("  gate ", "dim"), seg(t.gate.toFixed(2), t.gate > 0 ? "warning" : "dim"), seg(`  n ${t.n}`, "dim"));
      if (t.negative) row.push(seg(` (${t.negative}↓)`, "warning"));
    }
    return row;
  });
}

// ── /router models (list form) ──────────────────────────────────────────────

export interface PoolEntry {
  key: string;
  price: number;
  contextWindow?: number;
  efforts: string;
  /** Names + ranks of the tiers that currently resolve to this model. */
  tiers: Array<{ name: string; rank: number }>;
}

export function fmtContext(n: number | undefined): string {
  if (!n) return "?";
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
}

export function modelsRows(v: {
  pool: PoolEntry[];
  totalAvailable: number;
  filters: { include: string[]; exclude: string[]; maxCost: number; latestOnly: boolean };
  tiers: TierView[];
}): Row[] {
  const f = v.filters;
  const rows: Row[] = [title("Pool")];
  rows.push(
    kv("models", seg(`${v.pool.length}`, "accent"), seg(` of ${v.totalAvailable} available`, "dim")),
    kv(
      "filters",
      seg(`latest only ${f.latestOnly ? "on" : "off"}`, f.latestOnly ? "success" : "dim"),
      seg(`  ·  max cost ${f.maxCost ? `$${f.maxCost}` : "none"}`, f.maxCost ? "warning" : "dim"),
      seg(`  ·  include ${f.include.length ? f.include.join(",") : "all"}`, "dim"),
      seg(`  ·  exclude ${f.exclude.length ? f.exclude.join(",") : "none"}`, f.exclude.length ? "warning" : "dim"),
    ),
    BLANK,
    [seg("  ranked low → high capability  ($ = input+output per 1M tokens)", "dim")],
  );
  const keyW = Math.min(46, Math.max(...v.pool.map((m) => m.key.length), 10));
  v.pool.forEach((m, i) => {
    const row: Row = [seg(`  ${String(i + 1).padStart(2)}  `, "dim"), seg((m.key.length > keyW ? `${m.key.slice(0, keyW - 1)}…` : m.key).padEnd(keyW))];
    row.push(m.price === 0 ? seg("  free      ", "success") : seg(`  $${m.price}`.padEnd(12), "muted"));
    row.push(seg(`${fmtContext(m.contextWindow).padStart(5)} ctx  `, "dim"), seg((m.efforts.length > 16 ? `${m.efforts.slice(0, 15)}…` : m.efforts).padEnd(16), "muted"));
    for (const t of m.tiers) row.push(seg(` ◈ ${t.name}`, tierToken(t.rank, v.tiers.length)));
    rows.push(row);
  });
  rows.push(BLANK, title("Tiers"), ...tierRows(v.tiers, false));
  rows.push(BLANK, [seg("  Edit interactively: ", "dim"), seg("/router models", "accent")]);
  return rows;
}

// ── /router judges ──────────────────────────────────────────────────────────

export function judgesRows(v: {
  judges?: Array<{ id: string; api?: string }>;
  listError?: string;
  selectors: string[];
  answeredBy?: string;
  lastError?: string;
  timeoutMs: number;
}): Row[] {
  const rows: Row[] = [title("Judge models omp can use")];
  if (v.listError) rows.push([seg("  ✗ ", "error"), seg(`cannot list judges: ${v.listError}`, "error")]);
  else if (!v.judges?.length) rows.push([seg("  none", "warning"), seg("  /login to a judge provider (e.g. typesafe) or declare one in models.yml", "dim")]);
  else {
    const idW = Math.max(...v.judges.map((j) => j.id.length));
    for (const j of v.judges) {
      const active = v.selectors.includes(j.id) || (v.answeredBy !== undefined && j.id.endsWith(`/${v.answeredBy}`));
      rows.push([seg(active ? "  ● " : "  ○ ", active ? "success" : "dim"), seg(j.id.padEnd(idW), active ? "accent" : undefined), seg(j.api ? `  ${j.api}` : "", "dim")]);
    }
  }
  rows.push(BLANK, title("Evaluator"));
  rows.push(kv("selectors", seg(v.selectors.join(", ")), seg(`  ·  ${v.timeoutMs}ms timeout`, "dim")));
  rows.push(kv("syntax", seg("provider/id, @role, comma-separated fallbacks (omp --model)", "dim")));
  if (v.answeredBy) rows.push(kv("answered", seg(v.answeredBy, "success"), seg("  (last decision)", "dim")));
  if (v.lastError) rows.push(kv("last error", seg(v.lastError, "error")));
  rows.push(BLANK, [seg("  Choose one interactively: ", "dim"), seg("/router models", "accent"), seg("  (Judge tab)", "dim")]);
  return rows;
}

// ── /router test ────────────────────────────────────────────────────────────

export function testRows(v: {
  prompt: string;
  result?: {
    judge: string;
    latencyMs: number;
    choice: string;
    confidence: number;
    probabilities: Record<string, number> | null;
    adjustedChoice: string;
    adjustedConfidence: number;
    gate: number;
    reason: string;
    target?: string;
    thinking?: string;
  };
  error?: string;
  tiers: Array<{ name: string; rank: number }>;
}): Row[] {
  const count = v.tiers.length;
  const tone = (name: string) => {
    const t = v.tiers.find((x) => x.name === name);
    return t ? tierToken(t.rank, count) : "muted";
  };
  const shown = v.prompt.length > 90 ? `${v.prompt.slice(0, 89)}…` : v.prompt;
  const rows: Row[] = [title("Classification test"), kv("prompt", seg(shown, "muted"))];
  if (v.error || !v.result) {
    rows.push(BLANK, outcome("fail", `classifier failed: ${v.error ?? "unknown error"}`));
    return rows;
  }
  const r = v.result;
  rows.push(kv("judge", seg(r.judge, "success"), seg(`  ·  ${r.latencyMs}ms`, "dim")));
  rows.push(BLANK, title("Distribution"));
  const nameW = Math.max(...v.tiers.map((t) => t.name.length));
  for (const t of v.tiers) {
    const p = r.probabilities?.[t.name];
    const winner = t.name === r.choice;
    const bar = p === undefined ? "" : "█".repeat(Math.round(p * 24)).padEnd(24, "░");
    rows.push([seg("  ◈ ", tone(t.name)), seg(t.name.padEnd(nameW), tone(t.name)), seg("  "), seg(bar, winner ? tone(t.name) : "dim"), seg(p === undefined ? (winner ? `  ${r.confidence.toFixed(2)}` : "") : `  ${p.toFixed(3)}`, winner ? undefined : "dim"), seg(winner ? "  ◀ judge" : "", "dim")]);
  }
  if (!r.probabilities) rows.push([seg("  the judge returned only a choice and confidence", "dim")]);
  rows.push(BLANK, title("Decision"));
  const unc = r.reason.startsWith("uncertain");
  rows.push(
    kv("learned", seg(r.adjustedChoice, tone(r.adjustedChoice)), seg(` ${meter(r.adjustedConfidence)} ${r.adjustedConfidence.toFixed(2)}`, "dim"), seg(`  ·  gate ${r.gate.toFixed(2)}`, "dim")),
    kv("outcome", seg(r.reason, unc ? "warning" : "success"), r.target ? seg(`  →  ${r.target}`) : seg("  →  keep current model", "muted"), r.thinking ? seg(`  ·  thinking ${r.thinking}`, "dim") : seg("")),
  );
  return rows;
}

// ── /router log ─────────────────────────────────────────────────────────────

export interface LogEntry {
  ts: number;
  id: string;
  tier: string | null;
  tierRank: number;
  classified: string | null;
  confidence: number | null;
  action: string;
  target: string | null;
  reason: string;
  latencyMs: number;
  reward?: number;
}

export function logRows(entries: LogEntry[], tierCount: number, file: string): Row[] {
  if (!entries.length) return [title("Recent decisions"), [seg("  no decisions logged yet", "dim")], kv("file", seg(file, "dim"))];
  const tierW = Math.max(...entries.map((e) => (e.tier ?? e.classified ?? "-").length));
  const rows: Row[] = [title(`Recent decisions (${entries.length})`)];
  for (const e of entries) {
    const tier = e.tier ?? e.classified ?? "-";
    const tone = e.reason.startsWith("uncertain") ? "warning" : e.tier ? tierToken(e.tierRank, tierCount) : "error";
    const row: Row = [seg(`  ${new Date(e.ts).toISOString().slice(5, 16).replace("T", " ")}  `, "dim"), seg("◈ ", tone), seg(tier.padEnd(tierW), tone), seg(" ")];
    row.push(e.confidence === null ? seg("    ", "dim") : seg(meter(e.confidence), tone));
    row.push(seg(e.action === "switch" && e.target ? `  → ${e.target}` : "  keep", e.action === "switch" ? undefined : "muted"));
    row.push(seg(`  ${e.latencyMs}ms`, "dim"));
    const odd = e.reason !== "classified";
    if (odd) row.push(seg(`  ${e.reason}`, e.reason.startsWith("uncertain") ? "warning" : "error"));
    if (e.reward !== undefined) row.push(seg(`  ${e.reward >= 0 ? "+" : "−"}${Math.abs(e.reward).toFixed(2)}`, e.reward > 0 ? "success" : e.reward < 0 ? "error" : "dim"));
    rows.push(row);
  }
  rows.push(BLANK, kv("file", seg(file, "dim")));
  return rows;
}

// ── /router learn, feedback ─────────────────────────────────────────────────

export function learnRows(v: { tiers: TierView[]; enabled: boolean; minSamples: number; lr: number; message?: Row }): Row[] {
  const rows: Row[] = [];
  if (v.message) rows.push(v.message, BLANK);
  rows.push(title("Learned parameters"));
  rows.push(kv("learning", v.enabled ? seg("on", "success") : seg("off", "dim"), seg(`  ·  updates after ${v.minSamples} samples per tier  ·  lr ${v.lr}`, "dim")));
  rows.push(BLANK);
  const nameW = Math.max(...v.tiers.map((t) => t.name.length));
  for (const t of v.tiers) {
    const tone = tierToken(t.rank, v.tiers.length);
    const avg = t.n ? t.positive - t.negative : 0;
    rows.push([
      seg("  ◈ ", tone), seg(t.name.padEnd(nameW), tone), seg("  bias ", "dim"), biasSeg(t.bias), seg("  gate ", "dim"), seg(t.gate.toFixed(2), t.gate > 0 ? "warning" : "dim"),
      seg(`  n ${t.n}`, "dim"), seg(`  +${t.positive}`, t.positive ? "success" : "dim"), seg(` −${t.negative}`, t.negative ? "error" : "dim"), seg(t.n ? `  net ${avg >= 0 ? "+" : "−"}${Math.abs(avg)}` : "", "dim"),
    ]);
  }
  rows.push(BLANK, [seg("  bias shifts the classifier's odds toward a tier; gate is the confidence it needs to be chosen.", "dim")]);
  return rows;
}

// ── /router backtest ────────────────────────────────────────────────────────

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

export function backtestRows(v: {
  offline: OfflineReport;
  live?: LiveReport;
  corpus?: LiveReport & { labeled: number; distribution: Record<string, number> };
  tiers: string[];
  corpusFile: string;
  corpusEmpty: boolean;
  liveNeedsExcerpts: boolean;
  reportFile: string;
}): Row[] {
  const o = v.offline;
  const rows: Row[] = [title("Offline replay (current config + learned parameters)")];
  const same = o.replayable ? o.agree / o.replayable : 1;
  rows.push(
    kv("decisions", seg(`${o.total}`, "accent"), seg(`  ·  ${o.replayable} replayable`, "dim")),
    kv("unchanged", seg(`${o.agree}/${o.replayable}`, same === 1 ? "success" : "warning"), seg(`  ${pct(o.agree, o.replayable)}`, "dim"), seg(o.changed.length ? `  ·  ${o.changed.length} would change` : "", "warning")),
    kv("fixes", seg(`${o.negativeChanged}/${o.negativeTotal}`, o.negativeChanged ? "success" : "dim"), seg("  negative-outcome decisions now routed differently", "dim")),
    kv("regressions", seg(`${o.positiveChanged}/${o.positiveTotal}`, o.positiveChanged ? "warning" : "dim"), seg("  positive-outcome decisions now routed differently", "dim")),
  );
  const names = [...v.tiers, "(keep)"];
  const nameW = Math.max(...names.map((n) => n.length));
  rows.push(BLANK, [seg(`  ${"".padEnd(nameW)}  before  after`, "dim")]);
  names.forEach((n, i) => {
    const b = o.before[n] ?? 0;
    const a = o.after[n] ?? 0;
    const tone = n === "(keep)" ? "muted" : tierToken(Math.min(i, v.tiers.length - 1), v.tiers.length);
    rows.push([seg("  "), seg(n.padEnd(nameW), tone), seg(`  ${String(b).padStart(6)}  `), seg(String(a).padStart(5), a === b ? "dim" : "warning")]);
  });
  const matrix = (r: LiveReport, label: string, denominator: number): Row[] => {
    const out: Row[] = [BLANK, title(label)];
    out.push(
      kv("attempted", seg(`${r.attempted}`, "accent"), seg(`  ·  ${r.ok} ok  ·  `, "dim"), seg(`${r.errors} errors`, r.errors ? "error" : "dim")),
      kv("agreement", seg(`${r.agree}/${denominator}`, r.agree === denominator && denominator ? "success" : "warning"), seg(`  ${pct(r.agree, denominator)}`, "dim")),
      kv("latency", seg(`p50 ${percentile(r.latencies, 50)}ms  ·  p95 ${percentile(r.latencies, 95)}ms`, "muted")),
    );
    const exp = Object.keys(r.confusion);
    if (exp.length) {
      out.push(BLANK, [seg(`  expected ↓ / classified →  ${v.tiers.join("  ")}`, "dim")]);
      for (const e of exp) {
        const row: Row = [seg(`  ${e.padEnd(10)}`, "muted")];
        for (const t of v.tiers) {
          const n = r.confusion[e][t] ?? 0;
          row.push(seg(`${String(n).padStart(t.length)}  `, n === 0 ? "dim" : e === t ? "success" : "error"));
        }
        out.push(row);
      }
    }
    for (const e of r.errorSamples) out.push([seg("  ! ", "warning"), seg(e, "muted")]);
    return out;
  };
  if (v.live) {
    rows.push(...matrix(v.live, "Live re-classification of logged excerpts", v.live.ok));
    if (v.liveNeedsExcerpts) rows.push([seg("  no excerpts logged: enable logging.promptExcerpts", "warning")]);
  }
  if (v.corpus) {
    rows.push(...matrix(v.corpus, `Corpus`, v.corpus.labeled));
    if (v.corpusEmpty) rows.push([seg("  empty: add {\"prompt\",\"expected\"} lines to ", "warning"), seg(v.corpusFile, "dim")]);
  }
  rows.push(BLANK, kv("report", seg(v.reportFile, "dim")));
  return rows;
}

// ── /router config, help, results ───────────────────────────────────────────

export function configChangeRows(v: { op: "set" | "unset"; path: string; value?: unknown; file: string; warnings: string[] }): Row[] {
  const rows: Row[] = [
    outcome("ok", v.op === "set" ? `${v.path} = ${JSON.stringify(v.value)}` : `${v.path} reset to default`),
    kv("file", seg(v.file, "dim")),
  ];
  for (const w of v.warnings) rows.push([seg("  ! ", "warning"), seg(w, "muted")]);
  return rows;
}

const HELP_ROWS: Array<[string, string, string]> = [
  ["View", "/router", "status report"],
  ["View", "/router models", "interactive model & settings editor (list in non-TUI modes)"],
  ["View", "/router models list", "model pool ranking and tier assignments"],
  ["View", "/router judges", "judge models omp can use as the classifier"],
  ["View", "/router log [n]", "recent decisions with rewards"],
  ["Try", "/router test <prompt>", "classify without switching"],
  ["Control", "/router on|off", "toggle routing for this session"],
  ["Control", "/router reload", "re-read config and learning state"],
  ["Config", "/router config show [path]", "effective config"],
  ["Config", "/router config set <path> <value>", "edit the user config file"],
  ["Config", "/router config unset <path>", "reset a setting to its default"],
  ["Learn", "/router good|bad [note]", "rate the last routing decision"],
  ["Learn", "/router learn [show|reset|rebuild]", "learned per-tier bias and gates"],
  ["Learn", "/router backtest [--live] [--corpus] [--limit N]", "replay decisions under the current config"],
];

export function helpRows(prefix?: Row): Row[] {
  const rows: Row[] = [];
  if (prefix) rows.push(prefix, BLANK);
  let group = "";
  const cmdW = Math.max(...HELP_ROWS.map((h) => h[1].length));
  for (const [g, cmd, desc] of HELP_ROWS) {
    if (g !== group) {
      if (group) rows.push(BLANK);
      rows.push(title(g));
      group = g;
    }
    rows.push([seg("  "), seg(cmd.padEnd(cmdW), "accent"), seg(`  ${desc}`, "muted")]);
  }
  return rows;
}

export function reloadRows(file: string, warnings: string[]): Row[] {
  return [outcome("ok", "config and learning state reloaded"), kv("file", seg(file, "dim")), ...warnings.map((w): Row => [seg("  ! ", "warning"), seg(w, "muted")])];
}

export function feedbackRows(v: { good: boolean; tier: string; rank: number; count: number; decisionId: string; learn: TierView[]; enabled: boolean; minSamples: number; lr: number }): Row[] {
  const msg: Row = [seg(v.good ? "✓ " : "✗ ", v.good ? "success" : "error"), seg(`recorded ${v.good ? "+1" : "−1"} for `), seg(v.tier, tierToken(v.rank, v.count)), seg(`  (decision ${v.decisionId})`, "dim")];
  return learnRows({ tiers: v.learn, enabled: v.enabled, minSamples: v.minSamples, lr: v.lr, message: msg });
}
