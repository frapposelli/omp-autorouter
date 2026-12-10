// `/router status` as a sectioned, themed report. The view model is plain data (also stored as the
// message's `details`, so it re-renders after a resume); rows are built once and drawn either with
// theme colors (TUI) or as plain text (notifications, non-TUI modes).
// Pure module: the theme is injected.

import type { Row } from "./report.ts";
import { BLANK, kv, meter, plainRows, renderRows, seg, title, tierToken } from "./report.ts";
import type { ChipTheme } from "./statusbar.ts";
import type { TierView } from "./reports.ts";
import type { BreakerView } from "./reports.ts";
import { circuitRows, tierRows } from "./reports.ts";

export interface StatusView {
  state: "on" | "off-session" | "off-config";
  evaluator: { selectors: string[]; timeoutMs: number; answeredBy?: string; error?: string };
  current: { model: string; thinking: string };
  tiers: TierView[];
  routing: { minConfidence: number; onUncertain: string; onUnavailable: string; defaultTier: string; dryRun: boolean };
  /** Models with failures on record (see /router breaker). */
  breaker: BreakerView[];
  learning: { enabled: boolean; minSamples: number; judgeScoring: boolean };
  last?: {
    tier: string | null;
    classified: string | null;
    confidence: number | null;
    action: string;
    target: string | null;
    reason: string;
    latencyMs: number;
    dry?: boolean;
    wouldSwitch?: boolean;
  };
  paths: { config: string; state: string };
  warnings: string[];
}

export function statusRows(v: StatusView): Row[] {
  const rows: Row[] = [];
  const add = (label: string, ...rest: ReturnType<typeof seg>[]) => rows.push(kv(label, ...rest));

  const [dot, label, tone] =
    v.state === "on"
      ? ["●", "on", "success"]
      : v.state === "off-session"
        ? ["○", "off for this session", "warning"]
        : ["○", "disabled in config", "dim"];
  rows.push([
    seg("◈ autorouter", "accent"),
    seg("  "),
    seg(dot, tone),
    seg(` ${label}`, tone),
    ...(v.routing.dryRun && v.state === "on" ? [seg("  ·  dry run", "warning")] : []),
  ]);

  rows.push(BLANK, title("Evaluator"));
  add("judge", seg(v.evaluator.selectors.join(", ")), seg(`  ·  ${v.evaluator.timeoutMs}ms timeout`, "dim"));
  if (v.evaluator.error) add("last error", seg(v.evaluator.error, "error"));
  else if (v.evaluator.answeredBy)
    add("answered", seg(v.evaluator.answeredBy, "success"), seg("  (last decision)", "dim"));

  rows.push(BLANK, title("Session"));
  add("model", seg(v.current.model || "(none)"), seg(`  ·  thinking ${v.current.thinking}`, "muted"));

  rows.push(BLANK, title("Tiers"), ...tierRows(v.tiers, v.learning.enabled));

  rows.push(BLANK, title("Policy"));
  const r = v.routing;
  add(
    "route when",
    seg(`confidence ≥ ${r.minConfidence}`),
    seg("  ·  below: ", "dim"),
    seg(r.onUncertain),
    seg(`${r.onUncertain === "default" ? ` → ${r.defaultTier}` : ""}`, "dim"),
  );
  if (r.dryRun) add("mode", seg("dry run", "warning"), seg("  decisions are logged, models are never switched", "dim"));
  add("no judge", seg(r.onUnavailable === "default" ? `use ${r.defaultTier} tier` : "keep current model"));
  add(
    "learning",
    v.learning.enabled ? seg(`on  ·  min ${v.learning.minSamples} samples`, "success") : seg("off", "dim"),
    seg(`  ·  judge scoring ${v.learning.judgeScoring ? "on" : "off"}`, v.learning.judgeScoring ? "success" : "dim"),
  );

  if (v.last) {
    const l = v.last;
    rows.push(BLANK, title("Last decision"));
    const tier = v.tiers.find((t) => t.name === (l.tier ?? l.classified));
    const tone = l.reason.startsWith("uncertain") ? "warning" : tier ? tierToken(tier.rank, v.tiers.length) : "muted";
    const head: Row = [seg("  "), seg("◈ ", tone), seg(`${l.tier ?? l.classified ?? "—"}`, tone)];
    if (l.confidence !== null)
      head.push(seg(" "), seg(meter(l.confidence), tone), seg(` ${l.confidence.toFixed(2)}`, "dim"));
    head.push(
      l.dry
        ? l.wouldSwitch && l.target
          ? seg(`  ⊘  would switch to ${l.target}`, "warning")
          : seg("  ⊘  would keep the current model", "muted")
        : seg(l.action === "switch" && l.target ? `  →  ${l.target}` : "  (kept current model)"),
      seg(`  ·  ${l.latencyMs}ms`, "dim"),
    );
    rows.push(head);
    add(
      "reason",
      seg(l.reason, l.reason.startsWith("unavailable") || l.reason.startsWith("unresolved") ? "error" : "muted"),
    );
  }

  if (v.breaker.length) rows.push(BLANK, title("Circuit breaker"), ...circuitRows(v.breaker));

  rows.push(BLANK, title("Files"));
  add("config", seg(v.paths.config, "dim"));
  add("state", seg(v.paths.state, "dim"));

  if (v.warnings.length) {
    rows.push(BLANK, title("Config warnings"));
    for (const m of v.warnings) rows.push([seg("  ! ", "warning"), seg(m, "muted")]);
  }
  return rows;
}

export function renderStatusRows(v: StatusView, theme: ChipTheme, width: number): string[] {
  return renderRows(statusRows(v), theme, width);
}

export function renderStatusPlain(v: StatusView): string {
  return plainRows(statusRows(v));
}
