// `/router status` as a sectioned, themed report. The view model is plain data (also stored as the
// message's `details`, so it re-renders after a resume); rows are built once and drawn either with
// theme colors (TUI) or as plain text (notifications, non-TUI modes).
// Pure module: the theme is injected.

import type { ChipTheme } from "./statusbar.ts";
import { tierToken } from "./statusbar.ts";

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

export interface StatusView {
  state: "on" | "off-session" | "off-config";
  evaluator: { selectors: string[]; timeoutMs: number; answeredBy?: string; error?: string };
  current: { model: string; thinking: string };
  tiers: TierView[];
  routing: { minConfidence: number; onUncertain: string; onUnavailable: string; defaultTier: string };
  learning: { enabled: boolean; minSamples: number; judgeScoring: boolean };
  last?: {
    tier: string | null;
    classified: string | null;
    confidence: number | null;
    action: string;
    target: string | null;
    reason: string;
    latencyMs: number;
  };
  paths: { config: string; state: string };
  warnings: string[];
}

interface Seg {
  t: string;
  c?: string;
}
type Row = Seg[];

const seg = (t: string, c?: string): Seg => ({ t, c });

function signed(n: number): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}`;
}

function meter(conf: number): string {
  const lit = Math.max(1, Math.min(4, Math.round(conf * 4)));
  return "▰".repeat(lit) + "▱".repeat(4 - lit);
}

/** A section title with a rule filling the width: `── Tiers ─────`. */
function title(text: string, width: number): Row {
  const left = `── ${text} `;
  return [seg(left, "accent"), seg("─".repeat(Math.max(2, width - left.length)), "dim")];
}

export function buildRows(v: StatusView, width: number): Row[] {
  const rows: Row[] = [];
  const kv = (k: string, ...rest: Seg[]) => rows.push([seg(`  ${k.padEnd(11)}`, "muted"), ...rest]);
  const w = Math.max(40, width);

  const [dot, label, tone] =
    v.state === "on" ? ["●", "on", "success"] : v.state === "off-session" ? ["○", "off for this session", "warning"] : ["○", "disabled in config", "dim"];
  rows.push([seg("◈ autorouter", "accent"), seg("  "), seg(dot, tone), seg(` ${label}`, tone)]);

  rows.push([], title("Evaluator", w));
  kv("judge", seg(v.evaluator.selectors.join(", ")), seg(`  ·  ${v.evaluator.timeoutMs}ms timeout`, "dim"));
  if (v.evaluator.error) kv("last error", seg(v.evaluator.error, "error"));
  else if (v.evaluator.answeredBy) kv("answered", seg(v.evaluator.answeredBy, "success"), seg("  (last decision)", "dim"));

  rows.push([], title("Session", w));
  kv("model", seg(v.current.model || "(none)"), seg(`  ·  thinking ${v.current.thinking}`, "muted"));

  rows.push([], title("Tiers", w));
  const nameW = Math.max(...v.tiers.map((t) => t.name.length));
  const modelW = Math.min(44, Math.max(...v.tiers.map((t) => (t.model ?? "UNRESOLVED").length)));
  for (const t of v.tiers) {
    const tone = tierToken(t.rank, v.tiers.length);
    const row: Row = [seg("  "), seg("◈ ", tone), seg(t.name.padEnd(nameW), tone), seg("  ")];
    if (t.model) {
      const shown = t.model.length > modelW ? `${t.model.slice(0, modelW - 1)}…` : t.model;
      row.push(seg(shown.padEnd(modelW)), seg(`  ${t.thinking.padEnd(6)}`, "muted"));
      row.push(t.price === undefined || t.price === 0 ? seg("  free     ", "success") : seg(`  $${t.price}/Mtok`.padEnd(11), "muted"));
    } else {
      row.push(seg("UNRESOLVED".padEnd(modelW), "error"), seg(`  [${t.candidates.join(", ")}]`, "dim"));
    }
    if (v.learning.enabled) {
      row.push(seg("  bias ", "dim"), seg(signed(t.bias), Math.abs(t.bias) < 0.005 ? "dim" : t.bias > 0 ? "success" : "warning"));
      row.push(seg("  gate ", "dim"), seg(t.gate.toFixed(2), t.gate > 0 ? "warning" : "dim"));
      row.push(seg(`  n ${t.n}`, "dim"));
      if (t.negative) row.push(seg(` (${t.negative}↓)`, "warning"));
    }
    rows.push(row);
  }

  rows.push([], title("Policy", w));
  const r = v.routing;
  kv("route when", seg(`confidence ≥ ${r.minConfidence}`), seg("  ·  below: ", "dim"), seg(r.onUncertain), seg(`${r.onUncertain === "default" ? ` → ${r.defaultTier}` : ""}`, "dim"));
  kv("no judge", seg(r.onUnavailable === "default" ? `use ${r.defaultTier} tier` : "keep current model"));
  kv(
    "learning",
    v.learning.enabled ? seg(`on  ·  min ${v.learning.minSamples} samples`, "success") : seg("off", "dim"),
    seg(`  ·  judge scoring ${v.learning.judgeScoring ? "on" : "off"}`, v.learning.judgeScoring ? "success" : "dim"),
  );

  if (v.last) {
    const l = v.last;
    rows.push([], title("Last decision", w));
    const tier = v.tiers.find((t) => t.name === (l.tier ?? l.classified));
    const tone = l.reason.startsWith("uncertain") ? "warning" : tier ? tierToken(tier.rank, v.tiers.length) : "muted";
    const head: Row = [seg("  "), seg("◈ ", tone), seg(`${l.tier ?? l.classified ?? "—"}`, tone)];
    if (l.confidence !== null) head.push(seg(" "), seg(meter(l.confidence), tone), seg(` ${l.confidence.toFixed(2)}`, "dim"));
    head.push(seg(l.action === "switch" && l.target ? `  →  ${l.target}` : "  (kept current model)"), seg(`  ·  ${l.latencyMs}ms`, "dim"));
    rows.push(head);
    kv("reason", seg(l.reason, l.reason.startsWith("unavailable") || l.reason.startsWith("unresolved") ? "error" : "muted"));
  }

  rows.push([], title("Files", w));
  kv("config", seg(v.paths.config, "dim"));
  kv("state", seg(v.paths.state, "dim"));

  if (v.warnings.length) {
    rows.push([], title("Config warnings", w));
    for (const m of v.warnings) rows.push([seg("  ! ", "warning"), seg(m, "muted")]);
  }
  return rows;
}

/** Colored rows, each truncated to `width` visible cells (all glyphs used are single-cell). */
export function renderStatusRows(v: StatusView, theme: ChipTheme, width: number): string[] {
  return buildRows(v, width).map((row) => {
    let left = width;
    let out = "";
    for (const s of row) {
      if (left <= 0) break;
      const text = s.t.length > left ? `${s.t.slice(0, Math.max(0, left - 1))}…` : s.t;
      out += s.c ? theme.fg(s.c, text) : text;
      left -= text.length;
    }
    return out;
  });
}

export function renderStatusPlain(v: StatusView, width = 100): string {
  return buildRows(v, width).map((row) => row.map((s) => s.t).join("")).join("\n");
}
