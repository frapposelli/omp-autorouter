// Shared building blocks for every `/router` view: a report is rows of colored segments, stored as
// plain data (so it re-renders after a session resume), drawn with the theme in the TUI and as
// plain text elsewhere. Rows are always cut to the real width.
// Pure module: the theme is injected.

import { tierToken } from "./statusbar.ts";
import type { ChipTheme } from "./statusbar.ts";

export { tierToken };

/** One run of text. `c` is a theme foreground token; `fill` repeats `t` to the end of the row. */
export interface Seg {
  t: string;
  c?: string;
  fill?: boolean;
}
export type Row = Seg[];

export const seg = (t: string, c?: string): Seg => ({ t, c });

/** A section title with a rule filling the width: `── Tiers ─────`. */
export function title(text: string): Row {
  return [seg(`── ${text} `, "accent"), { t: "─", c: "dim", fill: true }];
}

/** `  label      value…`: a muted fixed-width label then the value segments. */
export function kv(label: string, ...rest: Seg[]): Row {
  return [seg(`  ${label.padEnd(11)}`, "muted"), ...rest];
}

export function signed(n: number): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}`;
}

export function meter(confidence: number): string {
  const lit = Math.max(1, Math.min(4, Math.round(confidence * 4)));
  return "▰".repeat(lit) + "▱".repeat(4 - lit);
}

export function biasSeg(bias: number): Seg {
  return seg(signed(bias), Math.abs(bias) < 0.005 ? "dim" : bias > 0 ? "success" : "warning");
}

export function plainLength(row: Row): number {
  return row.reduce((n, s) => n + (s.fill ? 0 : [...s.t].length), 0);
}

/** Pad (or truncate with …) a row to exactly `width` cells; fill segments are not expected inside. */
export function fitRow(row: Row, width: number): Row {
  const out: Row = [];
  let left = Math.max(0, width);
  for (const s of row) {
    if (left <= 0) break;
    const chars = [...s.t];
    if (chars.length > left) {
      out.push({ t: `${chars.slice(0, Math.max(0, left - 1)).join("")}…`, c: s.c });
      left = 0;
    } else {
      out.push({ t: s.t, c: s.c });
      left -= chars.length;
    }
  }
  if (left > 0) out.push({ t: " ".repeat(left) });
  return out;
}

/** Truncate to at most `width` cells and expand a trailing fill segment to the remaining space. */
export function layoutRow(row: Row, width: number): Row {
  const out: Row = [];
  let left = Math.max(0, width);
  for (const s of row) {
    if (left <= 0) break;
    if (s.fill) {
      out.push({ t: s.t.repeat(left), c: s.c });
      left = 0;
      continue;
    }
    const chars = [...s.t];
    if (chars.length > left) {
      out.push({ t: `${chars.slice(0, Math.max(0, left - 1)).join("")}…`, c: s.c });
      left = 0;
    } else {
      out.push({ t: s.t, c: s.c });
      left -= chars.length;
    }
  }
  return out;
}

export function paint(row: Row, theme: ChipTheme): string {
  return row.map((s) => (s.c ? theme.fg(s.c, s.t) : s.t)).join("");
}

/** Colored lines, each at most `width` cells. */
export function renderRows(rows: readonly Row[], theme: ChipTheme, width: number): string[] {
  return rows.map((r) => paint(layoutRow(r, width), theme));
}

export function plainRows(rows: readonly Row[], width = 100): string {
  return rows.map((r) => layoutRow(r, width).map((s) => s.t).join("").trimEnd()).join("\n");
}

/** Compact JSON-ish rendering with colored keys and values. */
export function jsonRows(value: unknown, indent = 2, depth = 0): Row[] {
  const pad = " ".repeat(indent * depth + 2);
  const scalar = (v: unknown): Seg => {
    if (typeof v === "string") return seg(JSON.stringify(v), "success");
    if (typeof v === "number") return seg(String(v), "accent");
    if (typeof v === "boolean") return seg(String(v), "warning");
    return seg(String(v), "dim");
  };
  if (Array.isArray(value)) {
    if (value.every((x) => x === null || typeof x !== "object") && JSON.stringify(value).length < 70)
      return [[seg(pad), ...value.flatMap((x, i) => (i ? [seg(", ", "dim"), scalar(x)] : [scalar(x)]))]];
    return value.flatMap((x) => (x !== null && typeof x === "object" ? [[seg(`${pad}-`, "dim")], ...jsonRows(x, indent, depth + 1)] : [[seg(`${pad}- `, "dim"), scalar(x)]]));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]): Row[] => {
      if (v !== null && typeof v === "object" && !(Array.isArray(v) && v.every((x) => x === null || typeof x !== "object") && JSON.stringify(v).length < 70))
        return [[seg(`${pad}${k}`, "muted"), seg(":", "dim")], ...jsonRows(v, indent, depth + 1)];
      const inline = jsonRows(v, indent, 0)[0] ?? [];
      return [[seg(`${pad}${k}`, "muted"), seg(": ", "dim"), ...inline.filter((s) => s.t.trim() !== "" || s.c)]];
    });
  }
  return [[seg(pad), scalar(value)]];
}

export const BLANK: Row = [];

/** A one-line outcome: `✓ message` (ok), `! message` (warn) or `✗ message` (fail). */
export function outcome(kind: "ok" | "warn" | "fail", message: string): Row {
  const [glyph, tone] = kind === "ok" ? ["✓", "success"] : kind === "warn" ? ["!", "warning"] : ["✗", "error"];
  return [seg(`${glyph} `, tone), seg(message)];
}
