// Shared building blocks for every `/router` view: a report is rows of colored segments, stored as
// plain data (so it re-renders after a session resume), drawn with the theme in the TUI and as
// plain text elsewhere. Rows are always cut to the real width.

import { clamp } from "../domain/numbers.ts";
import { replaceControlChars } from "../domain/textutil.ts";

/** The slice of omp's Theme the views use. */
export interface ChipTheme {
  fg(token: string, text: string): string;
  symbols?: { preset?: string };
}

/** Cells of a confidence meter, in the chip and in reports. */
export const METER_CELLS = 4;

/** How many of the meter's cells a confidence (0…1) lights: at least one, so a meter is never blank. */
export function litCells(confidence: number): number {
  return clamp(Math.round(confidence * METER_CELLS), 1, METER_CELLS);
}

/**
 * Tier colors follow omp's thinking ladder, so "how hard is this" reads the same way it does on the
 * composer border: cool for light work, warm/violet for the heavy tier.
 */
export function tierToken(rank: number, count: number): string {
  if (count <= 1) return "accent";
  const ladder = ["thinkingLow", "thinkingMedium", "thinkingHigh", "thinkingXhigh"];
  return ladder[Math.round((rank / (count - 1)) * (ladder.length - 1))] ?? "accent";
}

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
  return [seg(`  ${pad(label, 11)}`, "muted"), ...rest];
}

/** `n` with an explicit sign (a true minus, not a hyphen) and `digits` decimals. */
export function signed(n: number, digits = 2): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(digits)}`;
}

export function meter(confidence: number): string {
  const lit = litCells(confidence);
  return "▰".repeat(lit) + "▱".repeat(METER_CELLS - lit);
}

export function biasSeg(bias: number): Seg {
  return seg(signed(bias), Math.abs(bias) < 0.005 ? "dim" : bias > 0 ? "success" : "warning");
}

/** A reward as a signed, colored cell. */
export function rewardSeg(reward: number): Seg {
  return seg(`  ${signed(reward)}`, reward > 0 ? "success" : reward < 0 ? "error" : "dim");
}

/**
 * A price cell: `free` (also for an unknown price) or `$N`, with `/Mtok` when `perMtok`, padded to
 * `width` cells (0: no padding).
 */
export function priceSeg(price: number | undefined, perMtok = false, width = 12): Seg {
  return price
    ? seg(pad(`  $${price}${perMtok ? "/Mtok" : ""}`, width), "muted")
    : seg(pad("  free", width), "success");
}

// ── display width ───────────────────────────────────────────────────────────
// A terminal cell is not a character: CJK and emoji take two cells, combining marks and joiners none,
// and an emoji sequence (flag, ZWJ family, skin tone) is one glyph however many code points it has.

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]+$/u;

/** The glyphs (grapheme clusters) of `text`, in order. */
export function graphemes(text: string): string[] {
  return [...SEGMENTER.segment(text)].map((s) => s.segment);
}

/** Terminal cells one glyph occupies: 0, 1 or 2. */
export function glyphWidth(g: string): number {
  if (ZERO_WIDTH.test(g)) return 0;
  if (WIDE.test(g) || EMOJI_PRESENTATION.test(g) || (g.includes("\ufe0f") && PICTOGRAPHIC.test(g))) return 2;
  return 1;
}

/** Terminal cells `text` occupies. */
export function cells(text: string): number {
  let n = 0;
  for (const g of graphemes(text)) n += glyphWidth(g);
  return n;
}

/** The longest prefix of `text` that fits in `max` cells, cut at a glyph boundary. */
export function sliceCells(text: string, max: number): string {
  let used = 0;
  let out = "";
  for (const g of graphemes(text)) {
    const w = glyphWidth(g);
    if (used + w > max) break;
    out += g;
    used += w;
  }
  return out;
}

/** `text` cut to `max` cells with a trailing … when it does not fit. */
export function clip(text: string, max: number): string {
  if (cells(text) <= max) return text;
  return max <= 0 ? "" : `${sliceCells(text, max - 1)}…`;
}

/** Pad with spaces to `width` cells (never cuts). */
export function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - cells(text)));
}

/** Pad on the left to `width` cells (right-aligns numbers in a column). */
export function padLeft(text: string, width: number): string {
  return " ".repeat(Math.max(0, width - cells(text))) + text;
}

/**
 * What is safe to put on a terminal row: control characters (ESC, which would start an escape sequence;
 * newlines and tabs, which would end or stretch the row) become spaces. Rows hold text from logs, model
 * lists and judges, and may be stored and re-rendered later.
 */
export function visible(text: string): string {
  return replaceControlChars(text, " ");
}

function plainLength(row: Row): number {
  return row.reduce((n, s) => n + (s.fill ? 0 : cells(visible(s.t))), 0);
}

/** Pad (or truncate with …) a row to exactly `width` cells; fill segments are not expected inside. */
export function fitRow(row: Row, width: number): Row {
  const out = layoutRow(
    row.filter((s) => !s.fill),
    width,
  );
  const left = Math.max(0, width) - plainLength(out);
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
      // A fill is one single-cell glyph repeated. A stored row can hold any text there: it still gets
      // no more than the cells that are left.
      const glyph = visible(s.t);
      out.push({ t: cells(glyph) === 1 ? glyph.repeat(left) : sliceCells(glyph.repeat(left), left), c: s.c });
      left = 0;
      continue;
    }
    const text = visible(s.t);
    const w = cells(text);
    if (w > left) {
      out.push({ t: clip(text, left), c: s.c });
      left = 0;
    } else {
      out.push({ t: text, c: s.c });
      left -= w;
    }
  }
  return out;
}

/**
 * Rows read back from a stored message (`details.rows`): only well-formed ones are drawn. A message written
 * by another version, or damaged, falls back to the plain text content instead of throwing in the renderer.
 */
export function storedRows(value: unknown): Row[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows: Row[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) return undefined;
    const clean: Row = [];
    for (const s of row) {
      if (s === null || typeof s !== "object" || typeof (s as Seg).t !== "string") return undefined;
      const { t, c, fill } = s as Seg;
      clean.push({ t, ...(typeof c === "string" ? { c } : {}), ...(fill === true ? { fill } : {}) });
    }
    rows.push(clean);
  }
  return rows;
}

export function paint(row: Row, theme: ChipTheme): string {
  return row.map((s) => (s.c ? theme.fg(s.c, s.t) : s.t)).join("");
}

/** Colored lines, each at most `width` cells. */
export function renderRows(rows: readonly Row[], theme: ChipTheme, width: number): string[] {
  return rows.map((r) => paint(layoutRow(r, width), theme));
}

export function plainRows(rows: readonly Row[], width = 100): string {
  return rows
    .map((r) =>
      layoutRow(r, width)
        .map((s) => s.t)
        .join("")
        .trimEnd(),
    )
    .join("\n");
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
    return value.flatMap((x) =>
      x !== null && typeof x === "object"
        ? [[seg(`${pad}-`, "dim")], ...jsonRows(x, indent, depth + 1)]
        : [[seg(`${pad}- `, "dim"), scalar(x)]],
    );
  }
  if (value instanceof Map) return jsonRows(Object.fromEntries(value), indent, depth);
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]): Row[] => {
      if (
        v !== null &&
        typeof v === "object" &&
        !(Array.isArray(v) && v.every((x) => x === null || typeof x !== "object") && JSON.stringify(v).length < 70)
      )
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
