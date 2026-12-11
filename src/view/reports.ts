// Row builders for every `/router` subcommand. Pure data in, rows out (see report.ts).

import type { CorpusReport, LiveReport, OfflineReport } from "../domain/backtest.ts";
import { KEEP, percentile } from "../domain/backtest.ts";
import type { CircuitStatus } from "../domain/breaker.ts";
import { parseCandidate, parseReason } from "../domain/codes.ts";
import type { ChangeResult } from "../domain/config.ts";
import { warningText } from "../domain/config.ts";
import { clamp, percent } from "../domain/numbers.ts";
import type { Row, Seg } from "./report.ts";
import {
  BLANK,
  biasSeg,
  cells,
  clip,
  kv,
  meter,
  outcome,
  pad,
  padLeft,
  priceSeg,
  rewardSeg,
  seg,
  signed,
  title,
  tierToken,
} from "./report.ts";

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

/** The color of the tier called `name` among `tiers`; muted for a name that is not one of them. */
function tierTone(tiers: ReadonlyArray<{ name: string; rank: number }>, name: string | null): string {
  const t = tiers.find((x) => x.name === name);
  return t ? tierToken(t.rank, tiers.length) : "muted";
}

/** A reason's color: error when something failed, warning when the classifier was unsure, else `routed`. */
export function reasonTone(reason: string, routed: string): string {
  const { kind } = parseReason(reason);
  return kind === "failed" ? "error" : kind === "uncertain" ? "warning" : routed;
}

/** Cells of a probability bar. */
const BAR_CELLS = 24;

/** One row per tier: resolved model, thinking, price and (optionally) learned bias/gate. */
export function tierRows(tiers: readonly TierView[], learning: boolean): Row[] {
  const nameW = Math.max(...tiers.map((t) => cells(t.name)));
  const modelW = clamp(Math.max(...tiers.map((t) => cells(t.model ?? "UNRESOLVED"))), 0, 44);
  return tiers.map((t) => {
    const tone = toneOf(t, tiers.length);
    const row: Row = [seg("  "), seg("◈ ", tone), seg(pad(t.name, nameW), tone), seg("  ")];
    if (t.model) {
      row.push(seg(pad(clip(t.model, modelW), modelW)), seg(`  ${pad(t.thinking, 6)}`, "muted"));
      row.push(priceSeg(t.price, true));
    } else {
      row.push(seg(pad("UNRESOLVED", modelW), "error"), seg(`  [${t.candidates.join(", ")}]`, "dim"));
    }
    if (learning) {
      row.push(
        seg("  bias ", "dim"),
        biasSeg(t.bias),
        seg("  gate ", "dim"),
        seg(t.gate.toFixed(2), t.gate > 0 ? "warning" : "dim"),
        seg(`  n ${t.n}`, "dim"),
      );
      if (t.negative) row.push(seg(` (${t.negative}↓)`, "warning"));
    }
    return row;
  });
}

// ── /router models (list form) ──────────────────────────────────────────────

export interface PoolEntry {
  key: string;
  price: number;
  contextWindow?: number | null;
  efforts: string;
  /** Names + ranks of the tiers that currently resolve to this model. */
  tiers: Array<{ name: string; rank: number }>;
}

export function fmtContext(n: number | null | undefined): string {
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
  const keyW = clamp(Math.max(...v.pool.map((m) => cells(m.key))), 10, 46);
  v.pool.forEach((m, i) => {
    const row: Row = [seg(`  ${padLeft(String(i + 1), 2)}  `, "dim"), seg(pad(clip(m.key, keyW), keyW))];
    row.push(priceSeg(m.price));
    row.push(
      seg(`${padLeft(fmtContext(m.contextWindow), 5)} ctx  `, "dim"),
      seg(pad(clip(m.efforts, 16), 16), "muted"),
    );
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
  else if (!v.judges?.length)
    rows.push([
      seg("  none", "warning"),
      seg("  /login to a judge provider (e.g. typesafe) or declare one in models.yml", "dim"),
    ]);
  else {
    const idW = Math.max(...v.judges.map((j) => cells(j.id)));
    for (const j of v.judges) {
      const active = v.selectors.includes(j.id) || (v.answeredBy !== undefined && j.id.endsWith(`/${v.answeredBy}`));
      rows.push([
        seg(active ? "  ● " : "  ○ ", active ? "success" : "dim"),
        seg(pad(j.id, idW), active ? "accent" : undefined),
        seg(j.api ? `  ${j.api}` : "", "dim"),
      ]);
    }
  }
  rows.push(BLANK, title("Evaluator"));
  rows.push(kv("selectors", seg(v.selectors.join(", ")), seg(`  ·  ${v.timeoutMs}ms timeout`, "dim")));
  rows.push(kv("syntax", seg("provider/id, @role, comma-separated fallbacks (omp --model)", "dim")));
  if (v.answeredBy) rows.push(kv("answered", seg(v.answeredBy, "success"), seg("  (last decision)", "dim")));
  if (v.lastError) rows.push(kv("last error", seg(v.lastError, "error")));
  rows.push(BLANK, [
    seg("  Choose one interactively: ", "dim"),
    seg("/router models", "accent"),
    seg("  (Judge tab)", "dim"),
  ]);
  return rows;
}

/** Per-tier probability bars; the judge's pick is marked. Shared by `test` and `explain`. */
function distributionRows(
  tiers: ReadonlyArray<{ name: string; rank: number }>,
  probabilities: Record<string, number> | null,
  choice: string,
  confidence: number,
): Row[] {
  const tone = (name: string) => tierTone(tiers, name);
  const rows: Row[] = [];
  const nameW = Math.max(...tiers.map((t) => cells(t.name)));
  for (const t of tiers) {
    const p = probabilities?.[t.name];
    const winner = t.name === choice;
    const filled = p === undefined ? 0 : Math.round(p * BAR_CELLS);
    const bar = p === undefined ? "" : "█".repeat(filled) + "░".repeat(BAR_CELLS - filled);
    rows.push([
      seg("  ◈ ", tone(t.name)),
      seg(pad(t.name, nameW), tone(t.name)),
      seg("  "),
      seg(bar, winner ? tone(t.name) : "dim"),
      seg(
        p === undefined ? (winner ? `  ${confidence.toFixed(2)}` : "") : `  ${p.toFixed(3)}`,
        winner ? undefined : "dim",
      ),
      seg(winner ? "  ◀ judge" : "", "dim"),
    ]);
  }
  if (!probabilities) rows.push([seg("  the judge returned only a choice and confidence", "dim")]);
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
  const tone = (name: string) => tierTone(v.tiers, name);
  const shown = clip(v.prompt, 90);
  const rows: Row[] = [title("Classification test"), kv("prompt", seg(shown, "muted"))];
  if (v.error || !v.result) {
    rows.push(BLANK, outcome("fail", `classifier failed: ${v.error ?? "unknown error"}`));
    return rows;
  }
  const r = v.result;
  rows.push(kv("judge", seg(r.judge, "success"), seg(`  ·  ${r.latencyMs}ms`, "dim")));
  rows.push(BLANK, title("Distribution"), ...distributionRows(v.tiers, r.probabilities, r.choice, r.confidence));
  rows.push(BLANK, title("Decision"));
  rows.push(
    kv(
      "learned",
      seg(r.adjustedChoice, tone(r.adjustedChoice)),
      seg(` ${meter(r.adjustedConfidence)} ${r.adjustedConfidence.toFixed(2)}`, "dim"),
      seg(`  ·  gate ${r.gate.toFixed(2)}`, "dim"),
    ),
    kv(
      "outcome",
      seg(r.reason, reasonTone(r.reason, "success")),
      r.target ? seg(`  →  ${r.target}`) : seg("  →  keep current model", "muted"),
      r.thinking ? seg(`  ·  thinking ${r.thinking}`, "dim") : seg(""),
    ),
  );
  return rows;
}

// ── /router log ─────────────────────────────────────────────────────────────

/** A circuit as reports show it: the breaker's own status. */
export type BreakerView = Omit<CircuitStatus, "lastFailureAt">;

function fmtDuration(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60 < 10 ? "0" : ""}${s % 60}s` : `${s}s`;
}

/** One row per model with failures on record. */
export function circuitRows(entries: readonly BreakerView[]): Row[] {
  const keyW = clamp(Math.max(...entries.map((e) => cells(e.key))), 10, 44);
  return entries.map((e) => {
    const [glyph, tone, text] =
      e.state === "open"
        ? ["✗", "error", `open, trial in ${fmtDuration(e.retryInMs)}`]
        : e.state === "half-open"
          ? ["◐", "warning", "half-open, next switch is the trial"]
          : ["○", "dim", "closed"];
    const key = clip(e.key, keyW);
    return [
      seg(`  ${glyph} `, tone),
      seg(pad(key, keyW)),
      seg(`  ${text}`, tone),
      seg(`  ·  ${e.failures} failure${e.failures === 1 ? "" : "s"}`, "dim"),
      ...(e.lastFailure ? [seg(`  ·  ${e.lastFailure}`, "dim")] : []),
    ];
  });
}

export function breakerRows(v: {
  enabled: boolean;
  failureThreshold: number;
  cooldownMs: number;
  entries: BreakerView[];
  message?: Row;
}): Row[] {
  const rows: Row[] = [];
  if (v.message) rows.push(v.message, BLANK);
  rows.push(title("Circuit breaker"));
  rows.push(
    kv(
      "breaker",
      v.enabled ? seg("on", "success") : seg("off", "dim"),
      seg(`  ·  opens after ${v.failureThreshold} failures in a row  ·  ${fmtDuration(v.cooldownMs)} cooldown`, "dim"),
    ),
    kv(
      "counts",
      seg(
        "a provider retry or fallback while the session is on the model the router picked, or a refused switch",
        "dim",
      ),
    ),
  );
  rows.push(BLANK);
  if (!v.entries.length) rows.push([seg("  no failures on record; every model is available", "dim")]);
  else rows.push(...circuitRows(v.entries));
  rows.push(BLANK, [
    seg("  An open circuit makes tiers use their next candidate or the nearest model in the pool. ", "dim"),
    seg("/router breaker reset", "accent"),
    seg(" closes all.", "dim"),
  ]);
  return rows;
}

export function dryRunRows(v: { dry: boolean; fromConfig: boolean }): Row[] {
  return [
    v.dry
      ? outcome("warn", "dry run on: decisions are classified and logged, models are never switched")
      : outcome("ok", "dry run off: routing switches models"),
    kv("scope", seg("this session", "muted"), seg(v.fromConfig ? "" : "  (overrides routing.dryRun)", "dim")),
    kv("persist", seg("/router config set routing.dryRun true", "accent")),
  ];
}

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
  dry?: boolean;
  wouldSwitch?: boolean;
}

export function logRows(entries: LogEntry[], tierCount: number, file: string): Row[] {
  if (!entries.length)
    return [title("Recent decisions"), [seg("  no decisions logged yet", "dim")], kv("file", seg(file, "dim"))];
  const tierW = Math.max(...entries.map((e) => cells(e.tier ?? e.classified ?? "-")));
  const rows: Row[] = [title(`Recent decisions (${entries.length})`)];
  for (const e of entries) {
    const tier = e.tier ?? e.classified ?? "-";
    const unsure = parseReason(e.reason).kind === "uncertain";
    const tone = unsure ? "warning" : e.tier ? tierToken(e.tierRank, tierCount) : "error";
    const row: Row = [
      seg(`  ${new Date(e.ts).toISOString().slice(5, 16).replace("T", " ")}  `, "dim"),
      seg("◈ ", tone),
      seg(pad(tier, tierW), tone),
      seg(" "),
    ];
    row.push(e.confidence === null ? seg("    ", "dim") : seg(meter(e.confidence), tone));
    if (e.dry)
      row.push(e.wouldSwitch && e.target ? seg(`  ⊘ would → ${e.target}`, "warning") : seg("  ⊘ would keep", "muted"));
    else
      row.push(
        seg(
          e.action === "switch" && e.target ? `  → ${e.target}` : "  keep",
          e.action === "switch" ? undefined : "muted",
        ),
      );
    row.push(seg(`  ${e.latencyMs}ms`, "dim"));
    if (e.reason !== "classified") row.push(seg(`  ${e.reason}`, reasonTone(e.reason, "dim")));
    if (e.reward !== undefined) row.push(rewardSeg(e.reward));
    row.push(seg(`  ${e.id}`, "dim"));
    rows.push(row);
  }
  rows.push(BLANK, kv("file", seg(file, "dim")), [
    seg("  Details of one: ", "dim"),
    seg("/router explain <id>", "accent"),
  ]);
  return rows;
}

// ── /router learn, feedback ─────────────────────────────────────────────────

export function learnRows(v: {
  tiers: TierView[];
  enabled: boolean;
  minSamples: number;
  lr: number;
  message?: Row;
}): Row[] {
  const rows: Row[] = [];
  if (v.message) rows.push(v.message, BLANK);
  rows.push(title("Learned parameters"));
  rows.push(
    kv(
      "learning",
      v.enabled ? seg("on", "success") : seg("off", "dim"),
      seg(`  ·  updates after ${v.minSamples} samples per tier  ·  lr ${v.lr}`, "dim"),
    ),
  );
  rows.push(BLANK);
  const nameW = Math.max(...v.tiers.map((t) => cells(t.name)));
  for (const t of v.tiers) {
    const tone = tierToken(t.rank, v.tiers.length);
    const avg = t.n ? t.positive - t.negative : 0;
    rows.push([
      seg("  ◈ ", tone),
      seg(pad(t.name, nameW), tone),
      seg("  bias ", "dim"),
      biasSeg(t.bias),
      seg("  gate ", "dim"),
      seg(t.gate.toFixed(2), t.gate > 0 ? "warning" : "dim"),
      seg(`  n ${t.n}`, "dim"),
      seg(`  +${t.positive}`, t.positive ? "success" : "dim"),
      seg(` −${t.negative}`, t.negative ? "error" : "dim"),
      seg(t.n ? `  net ${signed(avg, 0)}` : "", "dim"),
    ]);
  }
  rows.push(BLANK, [
    seg("  bias shifts the classifier's odds toward a tier; gate is the confidence it needs to be chosen.", "dim"),
  ]);
  return rows;
}

// ── /router backtest ────────────────────────────────────────────────────────

export function backtestRows(v: {
  offline: OfflineReport;
  live?: LiveReport;
  corpus?: CorpusReport;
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
    kv(
      "unchanged",
      seg(`${o.agree}/${o.replayable}`, same === 1 ? "success" : "warning"),
      seg(`  ${percent(o.agree, o.replayable)}`, "dim"),
      seg(o.changed.length ? `  ·  ${o.changed.length} would change` : "", "warning"),
    ),
    kv(
      "fixes",
      seg(`${o.negativeChanged}/${o.negativeTotal}`, o.negativeChanged ? "success" : "dim"),
      seg("  negative-outcome decisions now routed differently", "dim"),
    ),
    kv(
      "regressions",
      seg(`${o.positiveChanged}/${o.positiveTotal}`, o.positiveChanged ? "warning" : "dim"),
      seg("  positive-outcome decisions now routed differently", "dim"),
    ),
  );
  const names = [...v.tiers, KEEP];
  const nameW = Math.max(...names.map((n) => cells(n)));
  rows.push(BLANK, [seg(`  ${" ".repeat(nameW)}  before  after`, "dim")]);
  names.forEach((n, i) => {
    const b = o.before.get(n) ?? 0;
    const a = o.after.get(n) ?? 0;
    const tone = n === KEEP ? "muted" : tierToken(Math.min(i, v.tiers.length - 1), v.tiers.length);
    rows.push([
      seg("  "),
      seg(pad(n, nameW), tone),
      seg(`  ${padLeft(String(b), 6)}  `),
      seg(padLeft(String(a), 5), a === b ? "dim" : "warning"),
    ]);
  });
  const matrix = (r: LiveReport, label: string, denominator: number): Row[] => {
    const out: Row[] = [BLANK, title(label)];
    out.push(
      kv(
        "attempted",
        seg(`${r.attempted}`, "accent"),
        seg(`  ·  ${r.ok} ok  ·  `, "dim"),
        seg(`${r.errors} errors`, r.errors ? "error" : "dim"),
      ),
      kv(
        "agreement",
        seg(`${r.agree}/${denominator}`, r.agree === denominator && denominator ? "success" : "warning"),
        seg(`  ${percent(r.agree, denominator)}`, "dim"),
      ),
      kv("latency", seg(`p50 ${percentile(r.latencies, 50)}ms  ·  p95 ${percentile(r.latencies, 95)}ms`, "muted")),
    );
    if (r.confusion.size) {
      out.push(BLANK, [seg(`  expected ↓ / classified →  ${v.tiers.join("  ")}`, "dim")]);
      for (const [e, got] of r.confusion) {
        const row: Row = [seg(`  ${pad(e, 10)}`, "muted")];
        for (const t of v.tiers) {
          const n = got.get(t) ?? 0;
          row.push(seg(`${padLeft(String(n), cells(t))}  `, n === 0 ? "dim" : e === t ? "success" : "error"));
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
    if (v.corpus.unknownLabels)
      rows.push([
        seg(
          `  ! ${v.corpus.unknownLabels} item${v.corpus.unknownLabels === 1 ? " has" : "s have"} an expected tier that is not configured; scored as unlabeled`,
          "warning",
        ),
      ]);
    if (v.corpusEmpty)
      rows.push([seg('  empty: add {"prompt","expected"} lines to ', "warning"), seg(v.corpusFile, "dim")]);
  }
  rows.push(BLANK, kv("report", seg(v.reportFile, "dim")));
  return rows;
}

// ── /router config, help, results ───────────────────────────────────────────

export function configChangeRows(v: {
  op: "set" | "unset";
  path: string;
  /** The setting's value after the change. */
  value?: unknown;
  file: string;
  result: ChangeResult;
}): Row[] {
  const file = kv("file", seg(v.file, "dim"));
  if (v.result.status === "refused") return [outcome("fail", v.result.why), file];
  const rows: Row[] = [
    outcome("ok", v.op === "set" ? `${v.path} = ${JSON.stringify(v.value)}` : `${v.path} reset to default`),
    file,
  ];
  if (v.result.status === "saved")
    for (const w of v.result.warnings) rows.push([seg("  ! ", "warning"), seg(warningText(w), "muted")]);
  return rows;
}

const HELP_ROWS: Array<[string, string, string]> = [
  ["View", "/router", "status report"],
  ["View", "/router models", "interactive model & settings editor (list in non-TUI modes)"],
  ["View", "/router models list", "model pool ranking and tier assignments"],
  ["View", "/router judges", "judge models omp can use as the classifier"],
  ["View", "/router log [n]", "recent decisions with rewards"],
  ["View", "/router explain [id]", "why one decision went the way it did (default: the last)"],
  ["Try", "/router test <prompt>", "classify without switching"],
  ["Control", "/router on|off", "toggle routing for this session"],
  ["Control", "/router dryrun [on|off]", "classify and log without ever switching models"],
  ["Control", "/router breaker [reset [model]]", "models taken out of rotation after repeated failures"],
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
  const cmdW = Math.max(...HELP_ROWS.map((h) => cells(h[1])));
  for (const [g, cmd, desc] of HELP_ROWS) {
    if (g !== group) {
      if (group) rows.push(BLANK);
      rows.push(title(g));
      group = g;
    }
    rows.push([seg("  "), seg(pad(cmd, cmdW), "accent"), seg(`  ${desc}`, "muted")]);
  }
  return rows;
}

export function reloadRows(file: string, warnings: string[]): Row[] {
  return [
    outcome("ok", "config and learning state reloaded"),
    kv("file", seg(file, "dim")),
    ...warnings.map((w): Row => [seg("  ! ", "warning"), seg(w, "muted")]),
  ];
}

export function feedbackRows(v: {
  good: boolean;
  tier: string;
  rank: number;
  count: number;
  decisionId: string;
  learn: TierView[];
  enabled: boolean;
  minSamples: number;
  lr: number;
}): Row[] {
  const msg: Row = [
    seg(v.good ? "✓ " : "✗ ", v.good ? "success" : "error"),
    seg(`recorded ${v.good ? "+1" : "−1"} for `),
    seg(v.tier, tierToken(v.rank, v.count)),
    seg(`  (decision ${v.decisionId})`, "dim"),
  ];
  return learnRows({ tiers: v.learn, enabled: v.enabled, minSamples: v.minSamples, lr: v.lr, message: msg });
}

// ── /router explain ─────────────────────────────────────────────────────────

export interface ExplainView {
  id: string;
  ts: number;
  trigger: string;
  dry: boolean;
  tiers: Array<{ name: string; rank: number }>;
  classification?: {
    judge: string | null;
    latencyMs: number;
    choice: string;
    confidence: number;
    probabilities: Record<string, number> | null;
  };
  bias: Record<string, number>;
  gates: Record<string, number>;
  /** Result of the policy under the config in force now, from the logged classification and learned parameters. */
  learned?: { choice: string; confidence: number; gate: number };
  policy: { minConfidence: number; onUncertain: string; onUnavailable: string; defaultTier: string };
  reason: string;
  selectedTier: string | null;
  resolution: {
    tried?: string[];
    via: string | null;
    target: string | null;
    thinking?: string;
    action: "switch" | "keep";
    wouldSwitch?: boolean;
    circuit?: string[];
    contextTokens: number;
  };
  outcomes: Array<{ source: string; reward: number; note?: string }>;
  excerpt?: string;
}

/** A logged reason in words. */
function reasonText(v: Pick<ExplainView, "reason" | "learned" | "policy" | "selectedTier">): string {
  const p = v.policy;
  const gate = v.learned
    ? ` (confidence ${v.learned.confidence.toFixed(2)}, needs ≥ ${v.learned.gate.toFixed(2)})`
    : "";
  const { code, detail } = parseReason(v.reason);
  switch (code) {
    case "classified":
      return `confident enough: routed to ${v.selectedTier ?? "its tier"}`;
    case "explore":
      return "exploration: routed to a neighbouring tier to test the boundary";
    case "uncertain:default":
      return `below the gate${gate}: used the default tier ${p.defaultTier}`;
    case "uncertain:keep":
      return `below the gate${gate}: kept the current model`;
    case "uncertain:escalate":
      return `below the gate${gate}: escalated one tier up`;
    case "unavailable":
      return `no judge answered (${detail}): ${p.onUnavailable === "default" ? `used the ${p.defaultTier} tier` : "kept the current model"}`;
    case "unresolved":
      return `no candidate model could take this turn (${detail}): kept the current model`;
    case "escalate":
      return `the checks kept failing (${detail}): the session moved up a tier`;
    case "setModel_refused":
      return "omp refused the model switch: kept the current model";
    case "setModel_failed":
      return `the switch failed (${detail}): kept the current model`;
    case "unknown":
      return detail;
  }
}

export function explainRows(v: ExplainView): Row[] {
  const tone = (name: string | null) => tierTone(v.tiers, name);
  const rows: Row[] = [
    [
      seg("◈ decision", "accent"),
      seg(`  ${v.id}`, "dim"),
      seg(`  ·  ${new Date(v.ts).toISOString().slice(0, 19).replace("T", " ")}`, "dim"),
      seg(`  ·  ${v.trigger}`, "dim"),
      ...(v.dry ? [seg("  ·  dry run", "warning")] : []),
    ],
  ];

  rows.push(BLANK, title("Classification"));
  if (v.classification) {
    const c = v.classification;
    rows.push(
      kv("judge", seg(c.judge ?? "unknown", c.judge ? "success" : "dim"), seg(`  ·  ${c.latencyMs}ms`, "dim")),
      BLANK,
      ...distributionRows(v.tiers, c.probabilities, c.choice, c.confidence),
    );
  } else rows.push([seg("  no judge answered", "error"), seg(`  ${v.reason}`, "dim")]);

  rows.push(BLANK, title("Learning"));
  const learned = v.tiers.filter((t) => (v.bias[t.name] ?? 0) !== 0 || (v.gates[t.name] ?? 0) !== 0);
  if (!learned.length) rows.push([seg("  no learned adjustments applied", "dim")]);
  const nameW = Math.max(...v.tiers.map((t) => cells(t.name)));
  for (const t of learned)
    rows.push([
      seg("  ◈ ", tone(t.name)),
      seg(pad(t.name, nameW), tone(t.name)),
      seg("  bias ", "dim"),
      biasSeg(v.bias[t.name] ?? 0),
      seg("  gate ", "dim"),
      seg((v.gates[t.name] ?? 0).toFixed(2), (v.gates[t.name] ?? 0) > 0 ? "warning" : "dim"),
    ]);
  if (v.learned)
    rows.push(
      kv(
        "adjusted",
        seg(v.learned.choice, tone(v.learned.choice)),
        seg(` ${meter(v.learned.confidence)} ${v.learned.confidence.toFixed(2)}`, "dim"),
        seg(
          `  ·  gate ${v.learned.gate.toFixed(2)} (max of minConfidence ${v.policy.minConfidence} and the tier's learned gate)`,
          "dim",
        ),
      ),
    );

  rows.push(BLANK, title("Policy"));
  rows.push(
    kv("tier", seg(v.selectedTier ?? "none", tone(v.selectedTier)), seg(`  ${v.reason}`, reasonTone(v.reason, "dim"))),
  );
  rows.push(kv("because", seg(reasonText(v))));

  rows.push(BLANK, title("Resolution"));
  const res = v.resolution;
  if (res.tried?.length) {
    for (const logged of res.tried) {
      const c = parseCandidate(logged);
      rows.push(
        c.rejected
          ? [
              seg("  ✗ ", "dim"),
              seg(c.spec, "muted"),
              seg(`  ${c.rejected}`, c.rejected === "circuit open" ? "error" : "warning"),
            ]
          : [seg("  ✓ ", "success"), seg(c.spec), seg(c.spec === res.via ? "  picked" : "", "dim")],
      );
    }
  } else
    rows.push([
      seg(v.selectedTier ? "  candidates were not recorded for this decision" : "  no tier was selected", "dim"),
    ]);
  const result: Seg[] = res.target
    ? v.dry
      ? res.wouldSwitch
        ? [
            seg("⊘ would switch to ", "warning"),
            seg(res.target),
            seg(res.thinking ? `  ·  thinking ${res.thinking}` : "", "dim"),
          ]
        : [seg("⊘ would keep the current model", "muted"), seg(`  (${res.target} is already in place)`, "dim")]
      : res.action === "switch"
        ? [
            seg("→ switched to ", "success"),
            seg(res.target),
            seg(res.thinking ? `  ·  thinking ${res.thinking}` : "", "dim"),
          ]
        : [seg("kept the current model", "muted"), seg(`  (${res.target} was already in place)`, "dim")]
    : [seg("kept the current model", "muted")];
  rows.push(
    kv("result", ...result),
    kv("context", seg(`~${res.contextTokens.toLocaleString("en-US")} tokens counted for the fit check`, "dim")),
  );
  if (res.circuit?.length) rows.push(kv("skipped", seg(res.circuit.join(", "), "error"), seg("  circuit open", "dim")));

  rows.push(BLANK, title("Outcome"));
  if (!v.outcomes.length)
    rows.push([seg(v.dry ? "  nothing was routed, so there is no outcome to learn from" : "  no feedback yet", "dim")]);
  for (const o of v.outcomes)
    rows.push([rewardSeg(o.reward), seg(`  ${o.source}`), seg(o.note ? `  ${o.note}` : "", "dim")]);
  if (v.excerpt) rows.push(BLANK, title("Prompt (redacted)"), [seg(`  ${v.excerpt}`, "muted")]);
  return rows;
}
