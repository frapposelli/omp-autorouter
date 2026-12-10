// The backtest report as Markdown: what `/router backtest` writes to a file next to the logs.

import type { LiveReport, OfflineReport } from "../domain/backtest.ts";
import { percentile } from "../domain/backtest.ts";
import type { AutorouterConfig } from "../domain/config.ts";
import { percent } from "../domain/numbers.ts";

const KEEP = "(keep)";

export function renderOffline(r: OfflineReport, cfg: AutorouterConfig): string {
  const names = [...cfg.tiers.map((t) => t.name), KEEP];
  const lines = [
    "## Offline replay (current config + learned params)",
    "",
    `Decisions: ${r.total}, replayable: ${r.replayable}, unchanged: ${r.agree} (${percent(r.agree, r.replayable)})`,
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
      lines.push(
        `| ${c.id} | ${new Date(c.ts).toISOString()} | ${c.from ?? KEEP} | ${c.to ?? KEEP} | ${c.reward ?? ""} |`,
      );
  }
  return lines.join("\n");
}

export function renderLive(title: string, r: LiveReport, tiers: readonly string[], denominator = r.ok): string {
  const lines = [
    `## ${title}`,
    "",
    `Attempted: ${r.attempted}, ok: ${r.ok}, errors: ${r.errors}`,
    `Agreement: ${r.agree}/${denominator} (${percent(r.agree, denominator)})`,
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
