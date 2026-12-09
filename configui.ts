// Interactive editor behind `/router models`: a two-pane panel in the style of omp's /model
// selector. Left: tiers and settings groups. Right: the selected group's settings, or a searchable
// model picker. Every change is written to the user config immediately.
// Pure module: the host (config persistence, model catalog, judge list) and theme are injected.

import type { AutorouterConfig, TierConfig } from "./config.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { CatalogModel, ModelFacade } from "./models.ts";
import { buildPool, effectiveThinking, modelKey, price, resolveTier } from "./models.ts";
import type { Row, Seg } from "./report.ts";
import { fitRow, paint, seg, tierToken } from "./report.ts";
import { fmtContext } from "./reports.ts";
import type { ChipTheme } from "./statusbar.ts";
import type { ThinkingLevel } from "./types.ts";

export type UiChange =
  | { kind: "set"; path: string; value: unknown }
  | { kind: "unset"; path: string }
  /** Edit one tier in the user config (materialized from the effective tiers on first edit). */
  | { kind: "tier"; index: number; patch: { model?: string[]; thinking?: ThinkingLevel; select?: Partial<TierConfig["select"]> } };

export interface ConfigUiHost {
  cfg(): AutorouterConfig;
  catalog(): readonly CatalogModel[];
  facade(): ModelFacade;
  currentKey(): string;
  judges(): Promise<Array<{ id: string; api?: string }>>;
  judgeStatus(): { answeredBy?: string; error?: string };
  /** Persist + reload. Returns a message to show (validation warning) or undefined. */
  apply(change: UiChange): string | undefined;
}

const COST_LADDER = [0, 1, 5, 10, 30, 60];
const CTX_LADDER = [0, 100_000, 200_000, 500_000, 1_000_000];
const TIMEOUT_LADDER = [1000, 2000, 4000, 8000, 15_000];
const EXPLORE_LADDER = [0, 0.05, 0.1, 0.2];
const SAMPLES_LADDER = [1, 3, 5, 10, 20];
const THINK_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "default"];
const THINK_TOKEN: Record<string, string> = { off: "thinkingOff", minimal: "thinkingMinimal", low: "thinkingLow", medium: "thinkingMedium", high: "thinkingHigh", xhigh: "thinkingXhigh", max: "thinkingMax" };

type Key = { name: string; char?: string };

/** Raw terminal input → a key. Unknown sequences map to `other` (ignored). */
export function parseKey(data: string): Key {
  const named: Record<string, string> = {
    "\x1b[A": "up", "\x1bOA": "up", "\x1b[B": "down", "\x1bOB": "down", "\x1b[C": "right", "\x1bOC": "right", "\x1b[D": "left", "\x1bOD": "left",
    "\r": "enter", "\n": "enter", "\x1b": "esc", "\t": "tab", "\x1b[Z": "backtab", "\x7f": "backspace", "\b": "backspace", "\x1b[3~": "delete",
    "\x1b[5~": "pageup", "\x1b[6~": "pagedown", "\x1b[H": "home", "\x1b[F": "end", "\x03": "ctrl-c",
  };
  if (named[data]) return { name: named[data] };
  if ([...data].length === 1 && data >= " " && data !== "\x7f") return { name: "char", char: data };
  return { name: "other" };
}

interface Item {
  label: string;
  value: Seg[];
  help?: string;
  /** Enter: open a sub-view, or toggle. */
  enter?: () => void;
  adjust?: (dir: -1 | 1) => void;
  reset?: () => void;
}

type Section = { kind: "tier"; index: number } | { kind: "pool" } | { kind: "judge" } | { kind: "policy" } | { kind: "learning" };

const GROUPS: Array<{ section: Section; label: string; glyph: string }> = [
  { section: { kind: "pool" }, label: "Model pool", glyph: "⬢" },
  { section: { kind: "judge" }, label: "Judge", glyph: "⚖" },
  { section: { kind: "policy" }, label: "Policy", glyph: "⚙" },
  { section: { kind: "learning" }, label: "Learning", glyph: "✦" },
];

function step<T extends number>(list: readonly T[], cur: number, dir: -1 | 1): T {
  let i = 0;
  let best = Number.POSITIVE_INFINITY;
  list.forEach((v, k) => {
    const d = Math.abs(v - cur);
    if (d < best) {
      best = d;
      i = k;
    }
  });
  return list[Math.max(0, Math.min(list.length - 1, i + dir))];
}

function cycle<T>(list: readonly T[], cur: T, dir: -1 | 1): T {
  const i = list.indexOf(cur);
  return list[(i + dir + list.length) % list.length];
}

const onOff = (b: boolean): Seg => seg(b ? "● on" : "○ off", b ? "success" : "dim");

interface Picker {
  tierIndex: number;
  query: string;
  cursor: number;
}

export class ConfigUi {
  private left = 0;
  private right = 0;
  private focus: "left" | "right" | "picker" = "left";
  private picker: Picker | undefined;
  private judges: Array<{ id: string; api?: string }> | undefined;
  private judgesError: string | undefined;
  private judgesLoading = false;
  private message: { text: string; tone: string } | undefined;
  changes = 0;

  constructor(
    private readonly host: ConfigUiHost,
    private readonly theme: ChipTheme,
    private readonly size: () => { columns: number; rows: number },
    private readonly requestRender: () => void,
    private readonly close: () => void,
  ) {}

  // ── structure ─────────────────────────────────────────────────────────────

  private sections(): Section[] {
    return [...this.host.cfg().tiers.map((_, index): Section => ({ kind: "tier", index })), ...GROUPS.map((g) => g.section)];
  }

  private current(): Section {
    const s = this.sections();
    return s[Math.min(this.left, s.length - 1)];
  }

  private commit(change: UiChange): void {
    const warn = this.host.apply(change);
    this.changes++;
    this.message = warn ? { text: warn, tone: "warning" } : undefined;
  }

  private setPath(path: string, value: unknown): void {
    this.commit({ kind: "set", path, value });
  }

  private toggle(label: string, path: string, get: () => boolean, help?: string): Item {
    return { label, value: [onOff(get())], help, enter: () => this.setPath(path, !get()), adjust: () => this.setPath(path, !get()), reset: () => this.commit({ kind: "unset", path }) };
  }

  private ladder(label: string, path: string, list: readonly number[], get: () => number, fmt: (n: number) => string, help?: string): Item {
    const v = get();
    return { label, value: [seg(fmt(v), v ? "accent" : "dim")], help, adjust: (d) => this.setPath(path, step(list, get(), d)), reset: () => this.commit({ kind: "unset", path }) };
  }

  private choice<T extends string>(label: string, path: string, options: readonly T[], get: () => T, help?: string): Item {
    return { label, value: [seg(get(), "accent")], help, enter: () => this.setPath(path, cycle(options, get(), 1)), adjust: (d) => this.setPath(path, cycle(options, get(), d)), reset: () => this.commit({ kind: "unset", path }) };
  }

  // ── items per section ─────────────────────────────────────────────────────

  private tierItems(index: number): Item[] {
    const cfg = this.host.cfg();
    const t = cfg.tiers[index];
    const def = DEFAULT_CONFIG.tiers.find((d) => d.name === t.name);
    const patchSel = (p: Partial<TierConfig["select"]>) => this.commit({ kind: "tier", index, patch: { select: p } });
    const chain: Seg[] = t.model.flatMap((c, i) => [...(i ? [seg(" → ", "dim")] : []), seg(c, c === "auto" ? "accent" : undefined)]);
    const lvl = t.thinking;
    return [
      {
        label: "Model",
        value: chain,
        help: "Enter: pick a model (pin, or add a fallback). The chain is tried in order; `auto` picks by capability rank.",
        enter: () => {
          this.picker = { tierIndex: index, query: "", cursor: 0 };
          this.focus = "picker";
        },
        reset: () => this.commit({ kind: "tier", index, patch: { model: def?.model ?? ["auto"] } }),
      },
      {
        label: "Thinking",
        value: [seg(lvl, THINK_TOKEN[lvl] ?? "muted")],
        help: "Thinking level applied after switching; clamped to what the model supports.",
        enter: () => this.commit({ kind: "tier", index, patch: { thinking: cycle(THINK_LEVELS, lvl, 1) } }),
        adjust: (d) => this.commit({ kind: "tier", index, patch: { thinking: cycle(THINK_LEVELS, lvl, d) } }),
        reset: () => def && this.commit({ kind: "tier", index, patch: { thinking: def.thinking } }),
      },
      {
        label: "Prefer",
        value: [seg(t.select.prefer, "accent")],
        help: "For `auto`: position = spread tiers across the ranking, cheapest, or best of the filtered pool.",
        enter: () => patchSel({ prefer: cycle(["position", "cheapest", "best"] as const, t.select.prefer, 1) }),
        adjust: (d) => patchSel({ prefer: cycle(["position", "cheapest", "best"] as const, t.select.prefer, d) }),
        reset: () => patchSel({ prefer: "position" }),
      },
      {
        label: "Max cost",
        value: [seg(t.select.maxCost ? `$${t.select.maxCost}/Mtok` : "no cap", t.select.maxCost ? "warning" : "dim")],
        help: "Ceiling on input+output USD per 1M tokens for this tier's `auto` pick.",
        adjust: (d) => patchSel({ maxCost: step(COST_LADDER, t.select.maxCost, d) }),
        reset: () => patchSel({ maxCost: 0 }),
      },
      {
        label: "Min context",
        value: [seg(t.select.minContext ? fmtContext(t.select.minContext) : "any", t.select.minContext ? "accent" : "dim")],
        help: "Smallest context window the `auto` pick may use.",
        adjust: (d) => patchSel({ minContext: step(CTX_LADDER, t.select.minContext, d) }),
        reset: () => patchSel({ minContext: 0 }),
      },
      {
        label: "Reasoning",
        value: [seg(t.select.requireReasoning ? "required" : "any model", t.select.requireReasoning ? "accent" : "dim")],
        help: "Only consider models with reasoning support for `auto`.",
        enter: () => patchSel({ requireReasoning: !t.select.requireReasoning }),
        adjust: () => patchSel({ requireReasoning: !t.select.requireReasoning }),
        reset: () => patchSel({ requireReasoning: false }),
      },
    ];
  }

  private poolItems(): Item[] {
    const cfg = this.host.cfg();
    const m = cfg.models;
    const providers = new Map<string, number>();
    for (const x of this.host.catalog()) providers.set(x.provider, (providers.get(x.provider) ?? 0) + 1);
    const excluded = (p: string) => m.exclude.includes(`${p}/*`);
    const items: Item[] = [
      this.toggle("Latest only", "models.latestOnly", () => m.latestOnly, "Keep only the newest revision of each model family (drops dated snapshots and older versions)."),
      this.toggle("Clamp thinking", "models.clampThinking", () => m.clampThinking, "Map each tier's thinking level onto the efforts the chosen model supports."),
      this.ladder("Max cost", "models.maxCost", COST_LADDER, () => m.maxCost, (n) => (n ? `$${n}/Mtok` : "no cap"), "Pool-wide ceiling. Shrinks the pool, so tiers spread over fewer models; prefer a per-tier cap."),
    ];
    for (const [p, n] of [...providers].sort((a, b) => a[0].localeCompare(b[0]))) {
      const off = excluded(p);
      const next = off ? m.exclude.filter((x) => x !== `${p}/*`) : [...m.exclude, `${p}/*`];
      items.push({
        label: `Provider ${p}`,
        value: [seg(off ? "○ excluded" : "● in pool", off ? "warning" : "success"), seg(`  ${n} model${n === 1 ? "" : "s"}`, "dim")],
        help: "Enter: include or exclude every model from this provider when `auto` picks.",
        enter: () => this.setPath("models.exclude", next),
        adjust: () => this.setPath("models.exclude", next),
      });
    }
    return items;
  }

  private judgeItems(): Item[] {
    const e = this.host.cfg().evaluator.omp;
    const sel = e.model;
    const items: Item[] = [
      {
        label: "@judge",
        value: [seg(sel.length === 1 && sel[0] === "@judge" ? "● selected" : "○", sel.length === 1 && sel[0] === "@judge" ? "success" : "dim"), seg("  omp's judge role and its fallbacks", "dim")],
        help: "Follow whatever omp's `judge` role is set to (/model → Roles).",
        enter: () => this.commit({ kind: "unset", path: "evaluator.omp.model" }),
      },
    ];
    if (this.judges === undefined) items.push({ label: this.judgesError ? "unavailable" : "loading…", value: [seg(this.judgesError ?? "asking omp for judge models", this.judgesError ? "error" : "dim")] });
    for (const j of this.judges ?? []) {
      const on = sel.includes(j.id);
      items.push({
        label: j.id,
        value: [seg(on ? "● selected" : "○", on ? "success" : "dim"), seg(j.api ? `  ${j.api}` : "", "dim")],
        help: "Enter: classify with this judge. Prepend it to the list in the config file for fallbacks.",
        enter: () => this.setPath("evaluator.omp.model", [j.id]),
      });
    }
    items.push(this.ladder("Timeout", "evaluator.omp.timeoutMs", TIMEOUT_LADDER, () => e.timeoutMs, (n) => `${n}ms`, "Startup of the judge gateway counts against this."));
    return items;
  }

  private policyItems(): Item[] {
    const r = this.host.cfg().routing;
    const names = this.host.cfg().tiers.map((t) => t.name);
    return [
      {
        label: "Confidence",
        value: [seg(`≥ ${r.minConfidence.toFixed(2)}`, "accent")],
        help: "Minimum judge confidence to route; below it the uncertainty policy applies.",
        adjust: (d) => this.setPath("routing.minConfidence", Math.max(0, Math.min(1, Math.round((r.minConfidence + d * 0.05) * 100) / 100))),
        reset: () => this.commit({ kind: "unset", path: "routing.minConfidence" }),
      },
      this.choice("Uncertain", "routing.onUncertain", ["default", "keep", "escalate"] as const, () => r.onUncertain as "default" | "keep" | "escalate", "Below the confidence: use the default tier, keep the current model, or go one tier up."),
      this.choice("No judge", "routing.onUnavailable", ["keep", "default"] as const, () => r.onUnavailable as "keep" | "default", "When no judge answers: keep the current model or use the default tier."),
      this.choice("Default tier", "routing.defaultTier", names, () => r.defaultTier, "Tier used by the `default` policies."),
      this.toggle("Notify", "routing.notify", () => r.notify, "Show a notification on every switch."),
    ];
  }

  private learningItems(): Item[] {
    const l = this.host.cfg().learning;
    return [
      this.toggle("Learning", "learning.enabled", () => l.enabled, "Adjust per-tier bias and gates from feedback."),
      this.toggle("Judge scoring", "learning.judgeScoring", () => l.judgeScoring, "Have the judge score each routed answer (one extra judge call per turn; sends the answer excerpt)."),
      this.ladder("Min samples", "learning.minSamples", SAMPLES_LADDER, () => l.minSamples, (n) => `${n}`, "Outcomes a tier needs before learning moves its bias."),
      this.ladder("Explore", "learning.exploreRate", EXPLORE_LADDER, () => l.exploreRate, (n) => (n ? `${Math.round(n * 100)}%` : "off"), "Occasionally route to a neighbouring tier to test the boundaries."),
    ];
  }

  private items(): Item[] {
    const s = this.current();
    switch (s.kind) {
      case "tier":
        return this.tierItems(s.index);
      case "pool":
        return this.poolItems();
      case "judge":
        if (this.judges === undefined && !this.judgesLoading) this.loadJudges();
        return this.judgeItems();
      case "policy":
        return this.policyItems();
      case "learning":
        return this.learningItems();
    }
  }

  private loadJudges(): void {
    this.judgesLoading = true;
    this.host
      .judges()
      .then((j) => {
        this.judges = j;
      })
      .catch((err: unknown) => {
        this.judgesError = (err as Error)?.message ?? String(err);
        this.judges = undefined;
      })
      .finally(() => {
        this.judgesLoading = false;
        this.requestRender();
      });
  }

  // ── model picker ──────────────────────────────────────────────────────────

  private pickerEntries(): Array<{ spec: string; row: Seg[]; text: string; model?: CatalogModel }> {
    const p = this.picker;
    if (!p) return [];
    const cfg = this.host.cfg();
    const facade = this.host.facade();
    const chain = cfg.tiers[p.tierIndex].model;
    const q = p.query.toLowerCase();
    const out: Array<{ spec: string; row: Seg[]; text: string; model?: CatalogModel }> = [];
    const mark = (spec: string) => (chain.includes(spec) ? seg("● ", "success") : seg("  "));
    out.push({ spec: "auto", text: "auto by capability rank", row: [mark("auto"), seg("auto", "accent"), seg("  choose by capability rank, per the tier's filters", "dim")] });
    for (const role of ["@default", "@slow", "@smol"]) {
      const m = facade.resolve(role);
      if (m) out.push({ spec: role, model: m, text: `${role} ${modelKey(m)}`, row: [mark(role), seg(role, "accent"), seg(`  → ${modelKey(m)}`, "muted")] });
    }
    const all = buildPool(this.host.catalog(), { include: [], exclude: [], maxCost: 0, latestOnly: false, clampThinking: true });
    const keyW = Math.min(44, Math.max(...all.map((m) => modelKey(m).length), 10));
    for (const m of all) {
      const key = modelKey(m);
      const efforts = m.thinking?.efforts?.join("/") ?? (m.reasoning ? "reasoning" : "");
      out.push({
        spec: key,
        model: m,
        text: `${key} ${efforts}`,
        row: [mark(key), seg((key.length > keyW ? `${key.slice(0, keyW - 1)}…` : key).padEnd(keyW), key === this.host.currentKey() ? "accent" : undefined), price(m) === 0 ? seg("  free      ", "success") : seg(`  $${price(m)}`.padEnd(12), "muted"), seg(`${fmtContext(m.contextWindow).padStart(5)}  `, "dim"), seg(efforts, "muted")],
      });
    }
    return q ? out.filter((e) => e.text.toLowerCase().includes(q)) : out;
  }

  private pickerKey(k: Key): void {
    const p = this.picker;
    if (!p) return;
    const entries = this.pickerEntries();
    const chain = this.host.cfg().tiers[p.tierIndex].model;
    const apply = (model: string[]) => this.commit({ kind: "tier", index: p.tierIndex, patch: { model } });
    switch (k.name) {
      case "esc":
        this.picker = undefined;
        this.focus = "right";
        return;
      case "up":
        p.cursor = Math.max(0, p.cursor - 1);
        return;
      case "down":
        p.cursor = Math.min(entries.length - 1, p.cursor + 1);
        return;
      case "pageup":
        p.cursor = Math.max(0, p.cursor - 10);
        return;
      case "pagedown":
        p.cursor = Math.min(entries.length - 1, p.cursor + 10);
        return;
      case "enter": {
        const e = entries[p.cursor];
        if (e) apply([e.spec]);
        this.picker = undefined;
        this.focus = "right";
        return;
      }
      case "tab": {
        const e = entries[p.cursor];
        if (e && !chain.includes(e.spec)) apply([...chain, e.spec]);
        else if (e && chain.length > 1) apply(chain.filter((c) => c !== e.spec));
        return;
      }
      case "backspace":
        p.query = p.query.slice(0, -1);
        p.cursor = 0;
        return;
      case "char":
        p.query += k.char ?? "";
        p.cursor = 0;
        return;
      default:
    }
  }

  // ── input ─────────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    const k = parseKey(data);
    if (k.name === "ctrl-c") return this.close();
    this.message = this.focus === "picker" ? undefined : this.message;
    if (this.focus === "picker") this.pickerKey(k);
    else if (this.focus === "left") this.leftKey(k);
    else this.rightKey(k);
    this.requestRender();
  }

  private leftKey(k: Key): void {
    const n = this.sections().length;
    switch (k.name) {
      case "up":
        this.left = (this.left - 1 + n) % n;
        this.right = 0;
        return;
      case "down":
        this.left = (this.left + 1) % n;
        this.right = 0;
        return;
      case "enter":
      case "right":
      case "tab":
        this.focus = "right";
        return;
      case "esc":
        return this.close();
      case "char":
        if (k.char === "q") this.close();
        return;
      default:
    }
  }

  private rightKey(k: Key): void {
    const items = this.items();
    this.right = Math.min(this.right, Math.max(0, items.length - 1));
    const it = items[this.right];
    switch (k.name) {
      case "up":
        this.right = Math.max(0, this.right - 1);
        return;
      case "down":
        this.right = Math.min(items.length - 1, this.right + 1);
        return;
      case "enter":
        it?.enter?.();
        return;
      case "char":
        if (k.char === " ") (it?.enter ?? it?.adjust?.bind(null, 1))?.call(null);
        return;
      case "left":
        if (it?.adjust) it.adjust(-1);
        else this.focus = "left";
        return;
      case "right":
        it?.adjust?.(1);
        return;
      case "backspace":
      case "delete":
        it?.reset?.();
        return;
      case "tab":
      case "esc":
        this.focus = "left";
        return;
      default:
    }
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  private leftRows(w: number): Row[] {
    const cfg = this.host.cfg();
    const facade = this.host.facade();
    const pool = buildPool(facade.list(), cfg.models);
    const rows: Row[] = [[seg(" ✦ ", "accent"), seg("Tiers", "muted")]];
    const sections = this.sections();
    sections.forEach((s, i) => {
      const sel = i === this.left;
      const cursor = sel ? seg(this.focus === "left" ? " ❯ " : " › ", "accent") : seg("   ");
      if (i === cfg.tiers.length) rows.push([seg(` ${"─".repeat(w - 2)}`, "dim")], [seg(" ⚑ ", "accent"), seg("Settings", "muted")]);
      if (s.kind === "tier") {
        const t = cfg.tiers[s.index];
        const tone = tierToken(s.index, cfg.tiers.length);
        const m = resolveTier(t, s.index, cfg, facade, pool).model;
        rows.push([cursor, seg("◈ ", tone), seg(t.name, sel ? tone : undefined), seg(m ? "" : "  ✗", "error")]);
      } else {
        const g = GROUPS.find((x) => x.section.kind === s.kind);
        rows.push([cursor, seg(`${g?.glyph ?? "•"} `, "accent"), seg(g?.label ?? s.kind, sel ? "accent" : undefined)]);
      }
    });
    return rows;
  }

  private rightRows(w: number, h: number): Row[] {
    if (this.focus === "picker" && this.picker) return this.pickerRows(w, h);
    const cfg = this.host.cfg();
    const s = this.current();
    const items = this.items();
    this.right = Math.min(this.right, Math.max(0, items.length - 1));
    const rows: Row[] = [];
    if (s.kind === "tier") {
      const t = cfg.tiers[s.index];
      rows.push([seg(` ◈ ${t.name}`, tierToken(s.index, cfg.tiers.length)), seg("  tier", "dim")], [seg(` ${t.criteria}`, "dim")]);
      rows.push(this.previewRow(t, s.index));
    } else {
      const g = GROUPS.find((x) => x.section.kind === s.kind);
      rows.push([seg(` ${g?.glyph ?? ""} ${g?.label ?? ""}`, "accent")]);
      if (s.kind === "judge") {
        const st = this.host.judgeStatus();
        rows.push([seg(" last answer ", "dim"), st.error ? seg(st.error, "error") : seg(st.answeredBy ?? "none yet", st.answeredBy ? "success" : "dim")]);
      }
    }
    rows.push([]);
    const labelW = Math.max(...items.map((i) => i.label.length), 8);
    const room = Math.max(3, h - rows.length - 3);
    const start = Math.max(0, Math.min(this.right - Math.floor(room / 2), items.length - room));
    items.slice(start, start + room).forEach((it, i) => {
      const sel = start + i === this.right;
      rows.push([seg(sel ? (this.focus === "right" ? " ❯ " : " › ") : "   ", "accent"), seg(it.label.padEnd(labelW), sel ? "accent" : "muted"), seg("  "), ...it.value]);
    });
    const help = items[this.right]?.help;
    while (rows.length < h - 2) rows.push([]);
    rows.push(help ? [seg(` ${help}`, "dim")] : []);
    if (this.message) rows.push([seg(` ! ${this.message.text}`, this.message.tone)]);
    return rows;
  }

  private previewRow(t: TierConfig, index: number): Row {
    const cfg = this.host.cfg();
    const res = resolveTier(t, index, cfg, this.host.facade());
    const m = res.model;
    if (!m) return [seg(" resolves to ", "dim"), seg("nothing", "error"), seg(`  ${res.tried.join(", ")}`, "dim")];
    const thinking = cfg.models.clampThinking ? effectiveThinking(t.thinking, m) : t.thinking;
    return [seg(" resolves to ", "dim"), seg(modelKey(m), "accent"), seg(price(m) === 0 ? "  free" : `  $${price(m)}/Mtok`, price(m) === 0 ? "success" : "muted"), seg(`  ${fmtContext(m.contextWindow)} ctx  thinking ${thinking}`, "dim")];
  }

  private pickerRows(w: number, h: number): Row[] {
    const p = this.picker as Picker;
    const t = this.host.cfg().tiers[p.tierIndex];
    const entries = this.pickerEntries();
    p.cursor = Math.min(p.cursor, Math.max(0, entries.length - 1));
    const rows: Row[] = [[seg(` Model for `, "dim"), seg(t.name, tierToken(p.tierIndex, this.host.cfg().tiers.length)), seg(`   chain: ${t.model.join(" → ")}`, "dim")], [seg(" 🔍 ", "dim"), seg(p.query || "type to search", p.query ? undefined : "dim"), seg("▏", "accent")], []];
    const room = Math.max(3, h - rows.length - 1);
    const start = Math.max(0, Math.min(p.cursor - Math.floor(room / 2), entries.length - room));
    entries.slice(start, start + room).forEach((e, i) => rows.push([seg(start + i === p.cursor ? " ❯ " : "   ", "accent"), ...e.row]));
    if (!entries.length) rows.push([seg("   no models match", "dim")]);
    void w;
    return rows;
  }

  render(width: number): string[] {
    const { rows: termRows } = this.size();
    const W = Math.max(20, width);
    const H = Math.max(10, Math.min(termRows - 4, 22));
    const narrow = W < 64;
    const lw = narrow ? 0 : Math.min(24, Math.floor(W * 0.28));
    const rw = W - 2 - (narrow ? 0 : lw + 1);
    const body = H - 3;
    const lrows = narrow ? [] : this.leftRows(lw);
    const rrows = this.rightRows(rw, body);
    const b = (t: string): Seg => seg(t, "dim");
    const out: Row[] = [];
    const title = " Router models ";
    out.push(narrow ? [b("╭─"), seg(title, "accent"), b("─".repeat(Math.max(0, W - 3 - title.length)) + "╮")] : [b("╭─"), seg(title, "accent"), b("─".repeat(Math.max(0, lw - 1 - title.length)) + "┬" + "─".repeat(rw) + "╮")]);
    for (let i = 0; i < body; i++) {
      const r = fitRow(rrows[i] ?? [], rw);
      out.push(narrow ? [b("│"), ...r, b("│")] : [b("│"), ...fitRow(lrows[i] ?? [], lw), b("│"), ...r, b("│")]);
    }
    out.push([b(narrow ? `├${"─".repeat(W - 2)}┤` : `├${"─".repeat(lw)}┴${"─".repeat(rw)}┤`)]);
    const hints =
      this.focus === "picker"
        ? "type to search · ↑/↓ · ⏎ pin · Tab add/remove fallback · ⎋ back"
        : this.focus === "right"
          ? "↑/↓ item · ←/→ adjust · ⏎ change · ⌫ reset · ⎋ back"
          : "↑/↓ section · ⏎/→ edit · ⎋ close";
    out.push([b("│"), ...fitRow([seg(` ${hints}`, "muted"), seg(this.changes ? `   ${this.changes} saved` : "", "success")], W - 2), b("│")]);
    out.push([b(`╰${"─".repeat(W - 2)}╯`)]);
    return out.map((r) => paint(fitRow(r, W), this.theme));
  }
}
