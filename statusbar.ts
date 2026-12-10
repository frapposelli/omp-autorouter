// The router's chip in omp's status line: one short, theme-colored segment woven into the
// existing bar (`status` segment), never a separate footer row.
// Pure module: the theme is injected (ctx.ui.theme at render time, so theme switches apply).

import { clamp } from "./numbers.ts";

/** The slice of omp's Theme the chip uses. */
export interface ChipTheme {
  fg(token: string, text: string): string;
  symbols?: { preset?: string };
}

export type ChipState =
  | { kind: "idle"; evaluator: string }
  | { kind: "off" }
  | { kind: "classifying" }
  | { kind: "unavailable" }
  | {
      kind: "decision";
      tier: string;
      /** 0-based rank among `tierCount` tiers, ascending capability. */
      rank: number;
      tierCount: number;
      confidence: number | null;
      /** Below the gate: routing fell back (keep/default/escalate). */
      uncertain: boolean;
      cached: boolean;
      /** Dry run: the tier is what the router would pick; nothing was switched. */
      dry?: boolean;
    };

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
  return ladder[Math.round((rank / (count - 1)) * (ladder.length - 1))];
}

function glyphs(theme: ChipTheme): { icon: string; full: string; empty: string; busy: string; cached: string } {
  return theme.symbols?.preset === "ascii"
    ? { icon: ">", full: "#", empty: ".", busy: "...", cached: "*" }
    : { icon: "◈", full: "▰", empty: "▱", busy: "⋯", cached: "↺" };
}

/** Confidence as a 4-cell meter: lit cells in the tier color, the rest dim. */
function meter(confidence: number, token: string, theme: ChipTheme): string {
  const g = glyphs(theme);
  const lit = litCells(confidence);
  const rest = METER_CELLS - lit;
  return theme.fg(token, g.full.repeat(lit)) + (rest ? theme.fg("dim", g.empty.repeat(rest)) : "");
}

export function renderChip(state: ChipState, theme: ChipTheme): string {
  const g = glyphs(theme);
  switch (state.kind) {
    case "off":
      return `${theme.fg("dim", g.icon)} ${theme.fg("dim", "router off")}`;
    case "idle":
      return `${theme.fg("muted", g.icon)} ${theme.fg("muted", state.evaluator)}`;
    case "classifying":
      return `${theme.fg("accent", g.icon)} ${theme.fg("muted", g.busy)}`;
    case "unavailable":
      return `${theme.fg("error", g.icon)} ${theme.fg("muted", "router offline")}`;
    case "decision": {
      const token = state.uncertain ? "warning" : tierToken(state.rank, state.tierCount);
      const label = theme.fg(token, `${state.tier}${state.uncertain ? "?" : ""}`);
      const conf = state.confidence === null ? "" : ` ${meter(state.confidence, token, theme)}`;
      const cached = state.cached ? theme.fg("dim", ` ${g.cached}`) : "";
      const dry = state.dry ? theme.fg("dim", " dry") : "";
      return `${theme.fg(token, g.icon)} ${label}${conf}${cached}${dry}`;
    }
  }
}

/** A status-line preset as omp defines it (STATUS_LINE_PRESETS) or as `custom` settings hold it. */
export interface PresetLayout {
  leftSegments: readonly string[];
  rightSegments: readonly string[];
  /** Option objects keyed by segment id. */
  segmentOptions?: object;
}

/** A layout as the `custom` settings take it. */
interface CustomLayout {
  leftSegments: string[];
  rightSegments: string[];
  segmentOptions: Record<string, Record<string, unknown>>;
}

export type Weave =
  /** Layout to apply (as `custom`). */
  | { kind: "woven"; layout: CustomLayout }
  /** `status` is already in the layout: nothing to rewrite. */
  | { kind: "present" }
  /** Preset layout unknown (preset table unavailable): leave the bar and its footer row alone. */
  | { kind: "unknown" };

function segmentOptionsOf(layout: PresetLayout): Array<[string, Record<string, unknown>]> {
  return Object.entries(layout.segmentOptions ?? {}).filter(
    (e): e is [string, Record<string, unknown>] => e[1] !== null && typeof e[1] === "object",
  );
}

/**
 * The active preset re-expressed as a `custom` layout with the `status` segment right after `model`
 * (end of the left side when there is no model segment). Preset segment options are kept, with the
 * user's own options layered on top. A non-`custom` preset missing from the table is never guessed:
 * the settings' lists are not the preset's lists, so rewriting from them would drop segments.
 */
export function wovenLayout(
  presetName: string,
  presets: Readonly<Record<string, PresetLayout>>,
  user: PresetLayout,
): Weave {
  const base = presetName === "custom" ? user : presets[presetName];
  if (!base) return { kind: "unknown" };
  if (base.leftSegments.includes("status") || base.rightSegments.includes("status")) return { kind: "present" };
  const at = base.leftSegments.indexOf("model");
  const leftSegments =
    at >= 0
      ? [...base.leftSegments.slice(0, at + 1), "status", ...base.leftSegments.slice(at + 1)]
      : [...base.leftSegments, "status"];
  const segmentOptions = Object.fromEntries(segmentOptionsOf(base));
  for (const [seg, opts] of segmentOptionsOf(user)) segmentOptions[seg] = { ...segmentOptions[seg], ...opts };
  return { kind: "woven", layout: { leftSegments, rightSegments: [...base.rightSegments], segmentOptions } };
}
