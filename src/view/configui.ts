// Interactive editor behind `/router models`: a two-pane panel in the style of omp's /model
// selector. Left: tiers and settings groups. Right: the selected group's settings, or a searchable
// model picker. Every change is written to the user config immediately, through the host passed in.

import { formatCandidate } from "../domain/codes.ts";
import type { AutorouterConfig, ChangeResult, ConfigChange, TierConfig } from "../domain/config.ts";
import { DEFAULT_CONFIG, tierNameError, warningText } from "../domain/config.ts";
import type { CatalogModel, ModelFacade } from "../domain/models.ts";
import { buildPool, modelKey, price, resolveTier, tierThinking } from "../domain/models.ts";
import { clamp, clampIndex } from "../domain/numbers.ts";
import { errorMessage } from "../domain/textutil.ts";
import type { ThinkingLevel } from "../domain/types.ts";
import { EFFORTS } from "../domain/types.ts";
import type { Act, Effect, Env, ItemActs, Nav, Target } from "./configfsm.ts";
import { initialNav, parseKey, reduce, reduceMouse, tokenize } from "./configfsm.ts";
import type { ChipTheme, Row, Seg } from "./report.ts";
import { cells, clip, fitRow, graphemes, glyphWidth, pad, padLeft, paint, priceSeg, seg, tierToken } from "./report.ts";
import { fmtContext } from "./reports.ts";

/** The terminal the editor is drawn in. */
export interface ConfigUiScreen {
  size(): { columns: number; rows: number };
  requestRender(): void;
  /** The editor is done (Esc at the top level). */
  close(): void;
}

export interface ConfigUiHost {
  cfg(): AutorouterConfig;
  catalog(): readonly CatalogModel[];
  facade(): ModelFacade;
  currentKey(): string;
  judges(): Promise<Array<{ id: string; api?: string }>>;
  judgeStatus(): { answeredBy?: string; error?: string };
  /** Persist + reload. */
  apply(change: ConfigChange): ChangeResult;
  /** Revert the latest change made in this editor; returns what was undone, or undefined when nothing was. */
  undo(): string | undefined;
  /** How many changes can still be undone. */
  undoDepth(): number;
}

const COST_LADDER = [0, 1, 5, 10, 30, 60];
const CTX_LADDER = [0, 100_000, 200_000, 500_000, 1_000_000];
const TIMEOUT_LADDER = [1000, 2000, 4000, 8000, 15_000];
const EXPLORE_LADDER = [0, 0.05, 0.1, 0.2];
const SAMPLES_LADDER = [1, 3, 5, 10, 20];
/** The order the editor cycles through. "auto" can only be set in the config file. */
const THINK_LEVELS: readonly ThinkingLevel[] = ["off", ...EFFORTS, "default"];
/** omp's theme token for a level (`thinkingOff`, `thinkingXhigh`, …). */
const thinkToken = (level: ThinkingLevel): string =>
  level === "default" || level === "auto" ? "muted" : `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;

interface Item extends ItemActs {
  label: string;
  value: Seg[];
  help?: string;
}

const change = (c: ConfigChange): Act => ({ type: "change", change: c });
const setAct = (path: string, value: unknown): Act => change({ kind: "set", path, value });
const unsetAct = (path: string): Act => change({ kind: "unset", path });

/** Per-row click targets of a pane, indexed by row inside the pane. */
type Hits = Array<Target | undefined>;

type Section =
  | { kind: "tier"; index: number }
  | { kind: "add" }
  | { kind: "pool" }
  | { kind: "judge" }
  | { kind: "policy" }
  | { kind: "learning" };

const GROUPS: Array<{ section: Section; label: string; glyph: string }> = [
  { section: { kind: "pool" }, label: "Model pool", glyph: "⬢" },
  { section: { kind: "judge" }, label: "Judge", glyph: "⚖" },
  { section: { kind: "policy" }, label: "Policy", glyph: "⚙" },
  { section: { kind: "learning" }, label: "Learning", glyph: "✦" },
];

function step(list: readonly number[], cur: number, dir: -1 | 1): number {
  let i = 0;
  let best = Number.POSITIVE_INFINITY;
  list.forEach((v, k) => {
    const d = Math.abs(v - cur);
    if (d < best) {
      best = d;
      i = k;
    }
  });
  return list[clampIndex(i + dir, list.length)] ?? cur;
}

function cycle<T>(list: readonly T[], cur: T, dir: -1 | 1): T {
  const i = list.indexOf(cur);
  return list[(i + dir + list.length) % list.length] ?? cur;
}

const onOff = (b: boolean): Seg => seg(b ? "● on" : "○ off", b ? "success" : "dim");

/** omp's judge models, as far as the editor knows them. */
type JudgeList =
  | { status: "unasked" }
  | { status: "loading" }
  | { status: "listed"; judges: Array<{ id: string; api?: string }> }
  | { status: "failed"; error: string };

export class ConfigUi {
  private nav: Nav = initialNav();
  private judgeList: JudgeList = { status: "unasked" };
  private message: { text: string; tone: string } | undefined;
  /** Hit map of the last render: which target each panel row holds. */
  private layout:
    { lw: number; left: Hits; right: Hits; body: number; undo?: { row: number; c0: number; c1: number } } | undefined;
  changes = 0;

  /** What the screen offers right now: the only thing the navigation reducer sees. */
  private readonly env: Env = {
    sections: () => this.sections().length,
    items: (nav) => this.itemsFor(nav.section),
    canUndo: () => this.host.undoDepth() > 0,
    pickerSpecs: (nav) => this.pickerEntries(nav).map((e) => e.spec),
    chain: (nav) => this.host.cfg().tiers[nav.section]?.model ?? [],
    tierIndex: (nav) => (this.sections()[nav.section]?.kind === "tier" ? nav.section : undefined),
    checkText: (purpose, text, tier) =>
      purpose === "criteria"
        ? undefined
        : tierNameError(
            text,
            this.host.cfg().tiers.map((t) => t.name),
            purpose === "rename" ? tier : undefined,
          ),
  };

  constructor(
    private readonly host: ConfigUiHost,
    private readonly theme: ChipTheme,
    private readonly screen: ConfigUiScreen,
  ) {}

  // ── structure ─────────────────────────────────────────────────────────────

  private sections(): Section[] {
    return [
      ...this.host.cfg().tiers.map((_, index): Section => ({ kind: "tier", index })),
      { kind: "add" },
      ...GROUPS.map((g) => g.section),
    ];
  }

  /** The section at `index`, clamped. `add` is always present, so it stands in for an empty list. */
  private sectionAt(index: number): Section {
    const all = this.sections();
    return all[Math.min(index, all.length - 1)] ?? { kind: "add" };
  }

  private current(): Section {
    return this.sectionAt(this.nav.section);
  }

  private commit(c: ConfigChange): void {
    const before = this.host.cfg().tiers.length;
    let result: ChangeResult;
    try {
      result = this.host.apply(c);
    } catch (err) {
      // The config file could not be read or written (hand-edited into invalid JSON, read-only, disk full).
      this.message = { text: `not saved: ${errorMessage(err)}`, tone: "error" };
      return;
    }
    this.message = undefined;
    if (result.status === "refused") this.message = { text: result.why, tone: "warning" };
    if (result.status !== "saved") return;
    this.changes++;
    this.followTierChange(c, before);
    const [first] = result.warnings;
    if (first) this.message = { text: warningText(first), tone: "warning" };
  }

  private undo(): void {
    const kindBefore = this.current().kind;
    let what: string | undefined;
    try {
      what = this.host.undo();
    } catch (err) {
      this.message = { text: `not undone: ${errorMessage(err)}`, tone: "error" };
      return;
    }
    this.message = what ? { text: `undid: ${what}`, tone: "success" } : { text: "nothing to undo", tone: "dim" };
    if (!what) return;
    this.changes = Math.max(0, this.changes - 1);
    // The undone change may have removed the section or item the cursor was on.
    const sections = this.sections().length;
    const section = Math.min(this.nav.section, sections - 1);
    const items = this.itemsFor(section).length;
    this.nav = {
      ...this.nav,
      section,
      item: clampIndex(this.nav.item, items),
      focus:
        section !== this.nav.section || this.sections()[section]?.kind !== kindBefore ? "sections" : this.nav.focus,
    };
  }

  /** Keep the cursor on the tier an edit created, moved or removed. */
  private followTierChange(c: ConfigChange, before: number): void {
    const n = this.host.cfg().tiers.length;
    if (c.kind === "addTier" && n > before) {
      this.nav = { ...this.nav, section: n - 1, focus: "items", item: 1 };
    } else if (c.kind === "moveTier") {
      this.nav = { ...this.nav, section: clampIndex(c.index + c.dir, n) };
    } else if (c.kind === "deleteTier") {
      this.nav = { ...this.nav, section: clampIndex(this.nav.section, n), focus: "sections", item: 0 };
    }
  }

  private toggle(label: string, path: string, get: () => boolean, help?: string): Item {
    const act = setAct(path, !get());
    return { label, value: [onOff(get())], help, enter: act, adjust: () => act, reset: unsetAct(path) };
  }

  private ladder(o: {
    label: string;
    path: string;
    list: readonly number[];
    get: () => number;
    fmt: (n: number) => string;
    help?: string;
  }): Item {
    const { label, path, list, get, fmt, help } = o;
    const v = get();
    return {
      label,
      value: [seg(fmt(v), v ? "accent" : "dim")],
      help,
      adjust: (d) => setAct(path, step(list, get(), d)),
      reset: unsetAct(path),
    };
  }

  private choice<T extends string>(o: {
    label: string;
    path: string;
    options: readonly T[];
    get: () => T;
    help?: string;
  }): Item {
    const { label, path, options, get, help } = o;
    return {
      label,
      value: [seg(get(), "accent")],
      help,
      enter: setAct(path, cycle(options, get(), 1)),
      adjust: (d) => setAct(path, cycle(options, get(), d)),
      reset: unsetAct(path),
    };
  }

  // ── items per section ─────────────────────────────────────────────────────

  private tierItems(index: number): Item[] {
    const cfg = this.host.cfg();
    const t = cfg.tiers[index];
    if (!t) return [];
    const def = DEFAULT_CONFIG.tiers.find((d) => d.name === t.name);
    const tierAct = (patch: {
      model?: string[];
      thinking?: ThinkingLevel;
      criteria?: string;
      select?: Partial<TierConfig["select"]>;
    }): Act => change({ kind: "tier", index, patch });
    const sel = (p: Partial<TierConfig["select"]>): Act => tierAct({ select: p });
    const chain: Seg[] = t.model.flatMap((c, i) => [
      ...(i ? [seg(" → ", "dim")] : []),
      seg(c, c === "auto" ? "accent" : undefined),
    ]);
    const lvl = t.thinking;
    const prefers = ["position", "cheapest", "best"] as const;
    return [
      {
        label: "Model",
        value: chain,
        help: "⏎ pick a model (pin, or add a fallback). The chain is tried in order; `auto` picks by capability rank.",
        enter: { type: "openPicker" },
        reset: tierAct({ model: def?.model ?? ["auto"] }),
      },
      {
        label: "Criteria",
        value: [seg(t.criteria, "muted")],
        help: "⏎ edit the rubric text the judge sees for this tier. It decides which prompts land here.",
        enter: { type: "openEditor", text: t.criteria, purpose: "criteria" },
        reset: def && tierAct({ criteria: def.criteria }),
      },
      {
        label: "Thinking",
        value: [seg(lvl, thinkToken(lvl))],
        help: "Thinking level applied after switching; clamped to what the model supports.",
        enter: tierAct({ thinking: cycle(THINK_LEVELS, lvl, 1) }),
        adjust: (d) => tierAct({ thinking: cycle(THINK_LEVELS, lvl, d) }),
        reset: def && tierAct({ thinking: def.thinking }),
      },
      {
        label: "Prefer",
        value: [seg(t.select.prefer, "accent")],
        help: "For `auto`: position = spread tiers across the ranking, cheapest, or best of the filtered pool.",
        enter: sel({ prefer: cycle(prefers, t.select.prefer, 1) }),
        adjust: (d) => sel({ prefer: cycle(prefers, t.select.prefer, d) }),
        reset: sel({ prefer: "position" }),
      },
      {
        label: "Max cost",
        value: [seg(t.select.maxCost ? `$${t.select.maxCost}/Mtok` : "no cap", t.select.maxCost ? "warning" : "dim")],
        help: "Ceiling on input+output USD per 1M tokens for this tier's `auto` pick.",
        adjust: (d) => sel({ maxCost: step(COST_LADDER, t.select.maxCost, d) }),
        reset: sel({ maxCost: 0 }),
      },
      {
        label: "Min context",
        value: [
          seg(t.select.minContext ? fmtContext(t.select.minContext) : "any", t.select.minContext ? "accent" : "dim"),
        ],
        help: "Smallest context window the `auto` pick may use.",
        adjust: (d) => sel({ minContext: step(CTX_LADDER, t.select.minContext, d) }),
        reset: sel({ minContext: 0 }),
      },
      {
        label: "Reasoning",
        value: [
          seg(t.select.requireReasoning ? "required" : "any model", t.select.requireReasoning ? "accent" : "dim"),
        ],
        help: "Only consider models with reasoning support for `auto`.",
        enter: sel({ requireReasoning: !t.select.requireReasoning }),
        adjust: () => sel({ requireReasoning: !t.select.requireReasoning }),
        reset: sel({ requireReasoning: false }),
      },
      {
        label: "Name",
        value: [seg(t.name, tierToken(index, cfg.tiers.length))],
        help: "⏎ rename this tier. The default tier and subagent mappings follow; learned stats move with it.",
        enter: { type: "openEditor", text: t.name, purpose: "rename" },
      },
      {
        label: "Rank",
        value: [
          seg(`${index + 1} of ${cfg.tiers.length}`, "accent"),
          seg(index === 0 ? "  least capable" : index === cfg.tiers.length - 1 ? "  most capable" : "", "dim"),
        ],
        help: "←/→ move the tier down or up. Order is capability: the judge and `escalate` rely on it.",
        adjust: (d) => change({ kind: "moveTier", index, dir: d }),
      },
      cfg.tiers.length > 2
        ? {
            label: "Delete",
            value: [seg("delete this tier…", "error")],
            help: "⏎ delete the tier after confirming.",
            enter: { type: "openConfirm" },
          }
        : {
            label: "Delete",
            value: [seg("needs at least 2 tiers", "dim")],
            help: "The router needs at least two tiers to choose between.",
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
      this.toggle(
        "Latest only",
        "models.latestOnly",
        () => m.latestOnly,
        "Keep only the newest revision of each model family (drops dated snapshots and older versions).",
      ),
      this.toggle(
        "Clamp thinking",
        "models.clampThinking",
        () => m.clampThinking,
        "Map each tier's thinking level onto the efforts the chosen model supports.",
      ),
      this.ladder({
        label: "Max cost",
        path: "models.maxCost",
        list: COST_LADDER,
        get: () => m.maxCost,
        fmt: (n) => (n ? `$${n}/Mtok` : "no cap"),
        help: "Pool-wide ceiling. Shrinks the pool, so tiers spread over fewer models; prefer a per-tier cap.",
      }),
    ];
    for (const [p, n] of [...providers].sort((a, b) => a[0].localeCompare(b[0]))) {
      const off = excluded(p);
      const next = off ? m.exclude.filter((x) => x !== `${p}/*`) : [...m.exclude, `${p}/*`];
      items.push({
        label: `Provider ${p}`,
        value: [
          seg(off ? "○ excluded" : "● in pool", off ? "warning" : "success"),
          seg(`  ${n} model${n === 1 ? "" : "s"}`, "dim"),
        ],
        help: "Enter: include or exclude every model from this provider when `auto` picks.",
        enter: setAct("models.exclude", next),
        adjust: () => setAct("models.exclude", next),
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
        value: [
          seg(
            sel.length === 1 && sel[0] === "@judge" ? "● selected" : "○",
            sel.length === 1 && sel[0] === "@judge" ? "success" : "dim",
          ),
          seg("  omp's judge role and its fallbacks", "dim"),
        ],
        help: "Follow whatever omp's `judge` role is set to (/model → Roles).",
        enter: unsetAct("evaluator.omp.model"),
      },
    ];
    const list = this.judgeList;
    if (list.status === "failed")
      items.push({
        label: "unavailable",
        value: [seg(list.error, "error")],
        help: "omp could not list its judge models. ⏎ asks again.",
        enter: { type: "loadJudges" },
      });
    else if (list.status !== "listed")
      items.push({ label: "loading…", value: [seg("asking omp for judge models", "dim")] });
    for (const j of list.status === "listed" ? list.judges : []) {
      const on = sel.includes(j.id);
      items.push({
        label: j.id,
        value: [seg(on ? "● selected" : "○", on ? "success" : "dim"), seg(j.api ? `  ${j.api}` : "", "dim")],
        help: "Enter: classify with this judge. Prepend it to the list in the config file for fallbacks.",
        enter: setAct("evaluator.omp.model", [j.id]),
      });
    }
    items.push(
      this.ladder({
        label: "Timeout",
        path: "evaluator.omp.timeoutMs",
        list: TIMEOUT_LADDER,
        get: () => e.timeoutMs,
        fmt: (n) => `${n}ms`,
        help: "Startup of the judge gateway counts against this.",
      }),
    );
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
        adjust: (d) =>
          setAct("routing.minConfidence", clamp(Math.round((r.minConfidence + d * 0.05) * 100) / 100, 0, 1)),
        reset: unsetAct("routing.minConfidence"),
      },
      this.choice({
        label: "Uncertain",
        path: "routing.onUncertain",
        options: ["default", "keep", "escalate"] as const,
        get: () => r.onUncertain,
        help: "Below the confidence: use the default tier, keep the current model, or go one tier up.",
      }),
      this.choice({
        label: "No judge",
        path: "routing.onUnavailable",
        options: ["keep", "default"] as const,
        get: () => r.onUnavailable,
        help: "When no judge answers: keep the current model or use the default tier.",
      }),
      this.choice({
        label: "Default tier",
        path: "routing.defaultTier",
        options: names,
        get: () => r.defaultTier,
        help: "Tier used by the `default` policies.",
      }),
      this.toggle("Notify", "routing.notify", () => r.notify, "Show a notification on every switch."),
      this.toggle(
        "Dry run",
        "routing.dryRun",
        () => r.dryRun,
        "Classify and log every prompt, but never switch models (see what the router would do).",
      ),
    ];
  }

  private learningItems(): Item[] {
    const l = this.host.cfg().learning;
    return [
      this.toggle("Learning", "learning.enabled", () => l.enabled, "Adjust per-tier bias and gates from feedback."),
      this.toggle(
        "Judge scoring",
        "learning.judgeScoring",
        () => l.judgeScoring,
        "Have the judge score each routed answer (one extra judge call per turn; sends the answer excerpt).",
      ),
      this.ladder({
        label: "Min samples",
        path: "learning.minSamples",
        list: SAMPLES_LADDER,
        get: () => l.minSamples,
        fmt: (n) => `${n}`,
        help: "Outcomes a tier needs before learning moves its bias.",
      }),
      this.ladder({
        label: "Explore",
        path: "learning.exploreRate",
        list: EXPLORE_LADDER,
        get: () => l.exploreRate,
        fmt: (n) => (n ? `${Math.round(n * 100)}%` : "off"),
        help: "Occasionally route to a neighbouring tier to test the boundaries.",
      }),
    ];
  }

  private itemsFor(section: number): Item[] {
    const s = this.sectionAt(section);
    switch (s.kind) {
      case "tier":
        return this.tierItems(s.index);
      case "add":
        return [
          {
            label: "Create",
            value: [seg("name a new tier…", "accent")],
            help: "⏎ name the tier. It starts as `auto` with a placeholder criteria; edit its criteria next.",
            enter: { type: "openEditor", text: "", purpose: "newTier" },
          },
        ];
      case "pool":
        return this.poolItems();
      case "judge":
        return this.judgeItems();
      case "policy":
        return this.policyItems();
      case "learning":
        return this.learningItems();
    }
  }

  /** Ask omp for its judge models; the answer (or the failure) is shown on the next paint. */
  private loadJudges(): void {
    if (this.judgeList.status === "loading") return;
    this.judgeList = { status: "loading" };
    Promise.resolve()
      .then(() => this.host.judges())
      .then(
        (judges) => {
          this.judgeList = { status: "listed", judges };
        },
        (err: unknown) => {
          this.judgeList = { status: "failed", error: errorMessage(err) };
        },
      )
      .finally(() => this.screen.requestRender());
  }

  // ── model picker ──────────────────────────────────────────────────────────

  private pickerEntries(nav: Nav): Array<{ spec: string; row: Seg[]; text: string; model?: CatalogModel }> {
    const cfg = this.host.cfg();
    const facade = this.host.facade();
    const chain = cfg.tiers[nav.section]?.model ?? [];
    const q = nav.picker.query.toLowerCase();
    const out: Array<{ spec: string; row: Seg[]; text: string; model?: CatalogModel }> = [];
    const mark = (spec: string) => (chain.includes(spec) ? seg("● ", "success") : seg("  "));
    out.push({
      spec: "auto",
      text: "auto by capability rank",
      row: [mark("auto"), seg("auto", "accent"), seg("  choose by capability rank, per the tier's filters", "dim")],
    });
    for (const role of ["@default", "@slow", "@smol"]) {
      const m = facade.resolve(role);
      if (m)
        out.push({
          spec: role,
          model: m,
          text: `${role} ${modelKey(m)}`,
          row: [mark(role), seg(role, "accent"), seg(`  → ${modelKey(m)}`, "muted")],
        });
    }
    const all = buildPool(this.host.catalog(), {
      include: [],
      exclude: [],
      maxCost: 0,
      latestOnly: false,
      clampThinking: true,
    });
    const keyW = clamp(Math.max(...all.map((m) => cells(modelKey(m)))), 10, 44);
    for (const m of all) {
      const key = modelKey(m);
      const efforts = m.thinking?.efforts?.join("/") ?? (m.reasoning ? "reasoning" : "");
      out.push({
        spec: key,
        model: m,
        text: `${key} ${efforts}`,
        row: [
          mark(key),
          seg(pad(clip(key, keyW), keyW), key === this.host.currentKey() ? "accent" : undefined),
          priceSeg(price(m)),
          seg(`${padLeft(fmtContext(m.contextWindow), 5)}  `, "dim"),
          seg(efforts, "muted"),
        ],
      });
    }
    return q ? out.filter((e) => e.text.toLowerCase().includes(q)) : out;
  }

  // ── input ─────────────────────────────────────────────────────────────────

  /** One terminal read: possibly several keys. Every key goes through the pure reducer. */
  handleInput(data: string): void {
    for (const tok of tokenize(data)) {
      const k = parseKey(tok);
      if (this.nav.focus !== "picker") this.message = undefined;
      if (this.apply(reduce(this.nav, k, this.env))) return;
    }
    this.screen.requestRender();
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  /** Row of the selected section in the last `leftRows`, so a short terminal can scroll to it. */
  private leftSelRow = 0;

  private leftRows(w: number, hit: Hits): Row[] {
    const cfg = this.host.cfg();
    const facade = this.host.facade();
    const pool = buildPool(facade.list(), cfg.models);
    const rows: Row[] = [[seg(" ✦ ", "accent"), seg("Tiers", "muted")]];
    const sections = this.sections();
    sections.forEach((s, i) => {
      const sel = i === this.nav.section;
      const cursor = sel ? seg(this.nav.focus === "sections" ? " ❯ " : " › ", "accent") : seg("   ");
      if (i === cfg.tiers.length + 1)
        rows.push([seg(` ${"─".repeat(Math.max(0, w - 2))}`, "dim")], [seg(" ⚑ ", "accent"), seg("Settings", "muted")]);
      hit[rows.length] = { t: "section", index: i };
      if (sel) this.leftSelRow = rows.length;
      if (s.kind === "tier") {
        const t = cfg.tiers[s.index];
        if (!t) return;
        const tone = tierToken(s.index, cfg.tiers.length);
        const m = resolveTier(t, cfg, facade, { index: s.index, pool }).model;
        rows.push([cursor, seg("◈ ", tone), seg(t.name, sel ? tone : undefined), seg(m ? "" : "  ✗", "error")]);
      } else if (s.kind === "add") {
        rows.push([cursor, seg("+ ", "success"), seg("New tier", sel ? "success" : "muted")]);
      } else {
        const g = GROUPS.find((x) => x.section.kind === s.kind);
        rows.push([cursor, seg(`${g?.glyph ?? "•"} `, "accent"), seg(g?.label ?? s.kind, sel ? "accent" : undefined)]);
      }
    });
    return rows;
  }

  private rightRows(w: number, h: number, hit: Hits): Row[] {
    if (this.nav.focus === "picker") return this.pickerRows(w, h, hit);
    if (this.nav.focus === "editor") return this.editorRows(w, h);
    if (this.nav.focus === "confirm") return this.confirmRows(h, hit);
    const cfg = this.host.cfg();
    const s = this.current();
    const items = this.itemsFor(this.nav.section);
    const cur = clampIndex(this.nav.item, items.length);
    const rows: Row[] = [];
    if (s.kind === "tier") {
      const t = cfg.tiers[s.index];
      if (t) {
        rows.push(
          [seg(` ◈ ${t.name}`, tierToken(s.index, cfg.tiers.length)), seg("  tier", "dim")],
          [seg(` ${t.criteria}`, "dim")],
        );
        rows.push(this.previewRow(t, s.index));
      }
    } else if (s.kind === "add") {
      rows.push(
        [seg(" + New tier", "success")],
        [seg(" Tiers are ordered by capability; the new one is added as the most capable.", "dim")],
      );
    } else {
      const g = GROUPS.find((x) => x.section.kind === s.kind);
      rows.push([seg(` ${g?.glyph ?? ""} ${g?.label ?? ""}`, "accent")]);
      if (s.kind === "judge") {
        const st = this.host.judgeStatus();
        rows.push([
          seg(" last answer ", "dim"),
          st.error ? seg(st.error, "error") : seg(st.answeredBy ?? "none yet", st.answeredBy ? "success" : "dim"),
        ]);
      }
    }
    rows.push([]);
    const labelW = Math.max(...items.map((i) => cells(i.label)), 8);
    // The help line and a message row come after the items: they must stay inside the pane.
    const reserve = 1 + (this.message ? 1 : 0);
    const room = Math.max(1, h - rows.length - reserve);
    const start = clamp(cur - Math.floor(room / 2), 0, items.length - room);
    items.slice(start, start + room).forEach((it, i) => {
      const sel = start + i === cur;
      hit[rows.length] = { t: "item", index: start + i };
      rows.push([
        seg(sel ? (this.nav.focus === "items" ? " ❯ " : " › ") : "   ", "accent"),
        seg(pad(it.label, labelW), sel ? "accent" : "muted"),
        seg("  "),
        ...it.value,
      ]);
    });
    const help = items[cur]?.help;
    while (rows.length < h - reserve) rows.push([]);
    rows.push(help ? [seg(` ${help}`, "dim")] : []);
    if (this.message)
      rows.push([
        seg(this.message.tone === "success" ? " ✓ " : " ! ", this.message.tone),
        seg(this.message.text, this.message.tone),
      ]);
    return rows;
  }

  private previewRow(t: TierConfig, index: number): Row {
    const cfg = this.host.cfg();
    const res = resolveTier(t, cfg, this.host.facade(), { index });
    const m = res.model;
    if (!m)
      return [
        seg(" resolves to ", "dim"),
        seg("nothing", "error"),
        seg(`  ${res.tried.map(formatCandidate).join(", ")}`, "dim"),
      ];
    const thinking = tierThinking(t, m, cfg);
    return [
      seg(" resolves to ", "dim"),
      seg(modelKey(m), "accent"),
      priceSeg(price(m), true, 0),
      seg(`  ${fmtContext(m.contextWindow)} ctx  thinking ${thinking}`, "dim"),
    ];
  }

  private editorRows(w: number, h: number): Row[] {
    const index = this.nav.section;
    const cfg = this.host.cfg();
    const t = cfg.tiers[index];
    if (!t) return [];
    const { text, cursor, purpose } = this.nav.editor;
    const glyphs = graphemes(text);
    const head: Row[] =
      purpose === "criteria"
        ? [
            [seg(" Criteria for ", "dim"), seg(t.name, tierToken(index, cfg.tiers.length))],
            [seg(" the rubric the judge reads to decide if a prompt belongs to this tier", "dim")],
          ]
        : purpose === "rename"
          ? [
              [seg(" Rename tier ", "dim"), seg(t.name, tierToken(index, cfg.tiers.length))],
              [seg(" the judge answers with this name: letters, digits, - and _", "dim")],
            ]
          : [[seg(" New tier", "success")], [seg(" name it: letters, digits, - and _", "dim")]];
    const rows: Row[] = [...head, []];

    // Wrap by terminal cells, one glyph at a time (a CJK character is two cells, an emoji sequence one glyph).
    const width = Math.max(8, w - 3);
    const lines: Array<[number, number]> = [];
    let start = 0;
    let used = 0;
    glyphs.forEach((g, i) => {
      const gw = glyphWidth(g);
      if (used + gw > width) {
        lines.push([start, i]);
        start = i;
        used = 0;
      }
      used += gw;
    });
    lines.push([start, glyphs.length]);
    // The caret is a cell of its own; at the end of a full line it starts the next one.
    if (cursor >= glyphs.length && used >= width) lines.push([glyphs.length, glyphs.length]);
    const caretLine = Math.max(
      0,
      lines.findIndex(([from, to], k) => cursor >= from && (cursor < to || k === lines.length - 1)),
    );

    // Show the lines around the caret: a criteria text is longer than the pane.
    const avail = Math.max(1, h - rows.length - 1);
    const first = clamp(caretLine - Math.floor(avail / 2), 0, lines.length - avail);
    lines.slice(first, first + avail).forEach(([from, to], k) => {
      if (first + k !== caretLine) {
        rows.push([seg(` ${glyphs.slice(from, to).join("")}`)]);
        return;
      }
      const at = clamp(cursor, from, to);
      rows.push([seg(` ${glyphs.slice(from, at).join("")}`), seg("▏", "accent"), seg(glyphs.slice(at, to).join(""))]);
    });
    while (rows.length < h - 1) rows.push([]);
    const problem = !text.trim()
      ? "cannot be empty"
      : this.env.checkText(purpose, text.trim(), this.env.tierIndex(this.nav));
    rows.push([
      seg(` ${glyphs.length} chars`, "dim"),
      seg(lines.length > avail ? `  ·  line ${caretLine + 1}/${lines.length}` : "", "dim"),
      seg(problem ? `  ${problem}` : "", "warning"),
    ]);
    return rows;
  }

  private confirmRows(h: number, hit: Hits): Row[] {
    const cfg = this.host.cfg();
    const index = this.nav.section;
    const t = cfg.tiers[index];
    const cur = this.nav.picker.cursor;
    const rows: Row[] = [
      [seg(" Delete tier ", "error"), seg(t?.name ?? "", tierToken(index, cfg.tiers.length)), seg("?", "error")],
      [
        seg(
          " Its learned bias and gate are dropped. The default tier and subagent mappings that use it move to a neighbour.",
          "dim",
        ),
      ],
      [],
    ];
    for (const [i, label, tone] of [
      [0, "Cancel", "accent"],
      [1, "Delete tier", "error"],
    ] as const) {
      hit[rows.length] = { t: "entry", index: i };
      rows.push([seg(cur === i ? " ❯ " : "   ", "accent"), seg(label, cur === i ? tone : "muted")]);
    }
    while (rows.length < h - 2) rows.push([]);
    return rows;
  }

  private pickerRows(_w: number, h: number, hit: Hits): Row[] {
    const p = this.nav.picker;
    const index = this.nav.section;
    const t = this.host.cfg().tiers[index];
    if (!t) return [];
    const entries = this.pickerEntries(this.nav);
    const cursor = clampIndex(p.cursor, entries.length);
    const rows: Row[] = [
      [
        seg(" Model for ", "dim"),
        seg(t.name, tierToken(index, this.host.cfg().tiers.length)),
        seg(`   chain: ${t.model.join(" → ")}`, "dim"),
      ],
      [seg(" 🔍 ", "dim"), seg(p.query || "type to search", p.query ? undefined : "dim"), seg("▏", "accent")],
      [],
    ];
    const room = Math.max(3, h - rows.length - 1);
    const start = clamp(cursor - Math.floor(room / 2), 0, entries.length - room);
    entries.slice(start, start + room).forEach((e, i) => {
      hit[rows.length] = { t: "entry", index: start + i };
      rows.push([seg(start + i === cursor ? " ❯ " : "   ", "accent"), ...e.row]);
    });
    if (!entries.length) rows.push([seg("   no models match; ⌫ edits the search, ⎋ goes back", "dim")]);
    return rows;
  }

  /** `Router models › Tiers › simple › Model`: where you are, so a way back is always visible. */
  private breadcrumb(): string {
    const s = this.current();
    const name =
      s.kind === "tier"
        ? (this.host.cfg().tiers[s.index]?.name ?? "tier")
        : s.kind === "add"
          ? "New tier"
          : (GROUPS.find((g) => g.section.kind === s.kind)?.label ?? s.kind);
    const parts =
      this.nav.focus === "sections"
        ? ["Router models"]
        : this.nav.focus === "items"
          ? ["Router", name]
          : this.nav.focus === "editor"
            ? [name, { criteria: "Criteria", rename: "Rename", newTier: "Name" }[this.nav.editor.purpose]]
            : this.nav.focus === "confirm"
              ? [name, "Delete"]
              : [name, "Model"];
    return ` ${parts.join(" › ")} `;
  }

  render(width: number): string[] {
    const { rows: termRows } = this.screen.size();
    const W = Math.max(20, width);
    const H = clamp(termRows - 4, 10, 22);
    const narrow = W < 64;
    const lw = narrow ? 0 : Math.min(24, Math.floor(W * 0.28));
    const rw = W - 2 - (narrow ? 0 : lw + 1);
    const body = H - 3;
    // A narrow terminal shows one pane at a time: the section list, or the section's contents.
    const leftHits: Hits = [];
    const rightHits: Hits = [];
    let lrows = narrow ? [] : this.leftRows(lw, leftHits);
    if (lrows.length > body) {
      // A short terminal: scroll the section list so the selected section stays on screen.
      const from = clamp(this.leftSelRow - Math.floor(body / 2), 0, lrows.length - body);
      lrows = lrows.slice(from, from + body);
      leftHits.splice(0, leftHits.length, ...leftHits.slice(from, from + body));
    }
    let rrows =
      narrow && this.nav.focus === "sections" ? this.leftRows(rw, rightHits) : this.rightRows(rw, body, rightHits);
    if (rrows.length > body && narrow && this.nav.focus === "sections") {
      const from = clamp(this.leftSelRow - Math.floor(body / 2), 0, rrows.length - body);
      rrows = rrows.slice(from, from + body);
      rightHits.splice(0, rightHits.length, ...rightHits.slice(from, from + body));
    }
    const b = (t: string): Seg => seg(t, "dim");
    const out: Row[] = [];
    const room = narrow ? W - 3 : lw - 1;
    const crumb = this.breadcrumb();
    const title = clip(crumb, room);
    const titleW = cells(title);
    out.push(
      narrow
        ? [b("╭─"), seg(title, "accent"), b("─".repeat(Math.max(0, W - 3 - titleW)) + "╮")]
        : [b("╭─"), seg(title, "accent"), b("─".repeat(Math.max(0, lw - 1 - titleW)) + "┬" + "─".repeat(rw) + "╮")],
    );
    for (let i = 0; i < body; i++) {
      const r = fitRow(rrows[i] ?? [], rw);
      out.push(narrow ? [b("│"), ...r, b("│")] : [b("│"), ...fitRow(lrows[i] ?? [], lw), b("│"), ...r, b("│")]);
    }
    out.push([b(narrow ? `├${"─".repeat(W - 2)}┤` : `├${"─".repeat(lw)}┴${"─".repeat(rw)}┤`)]);
    const hints =
      this.nav.focus === "confirm"
        ? "↑/↓ choose · ⏎ confirm · y delete · n/⎋ cancel"
        : this.nav.focus === "editor"
          ? "type · ←/→ move · ⏎ save · ⌃U clear · ⎋ cancel"
          : this.nav.focus === "picker"
            ? "type to search · ↑/↓ · ⏎ pin · Tab add/remove fallback · ⎋ back"
            : this.nav.focus === "items"
              ? "↑/↓ ←/→ ⏎ change · ⌫ reset · u undo · ⎋ back"
              : "↑/↓ or click · ⏎/→ open · u undo · ⎋ close";
    const depth = this.host.undoDepth();
    const undoLabel = depth ? ` ↶ undo (${depth}) ` : "";
    const undoW = cells(undoLabel);
    out.push([
      b("│"),
      ...fitRow(
        [seg(` ${hints}`, "muted"), seg(this.changes ? `   ${this.changes} saved` : "", "success")],
        W - 2 - undoW,
      ),
      ...(undoLabel ? [seg(undoLabel, "accent")] : []),
      b("│"),
    ]);
    const undoSpan = undoLabel ? { row: body + 2, c0: W - 1 - undoW, c1: W - 2 } : undefined;
    out.push([b(`╰${"─".repeat(W - 2)}╯`)]);
    this.layout = { lw: narrow ? 0 : lw, left: leftHits, right: rightHits, body, undo: undoSpan };
    return out.map((r) => paint(fitRow(r, W), this.theme));
  }

  /** Pasted text: inserted into the search box or text editor in one edit; ignored elsewhere. */
  paste(text: string): void {
    if (this.nav.focus !== "picker" && this.nav.focus !== "editor") return;
    if (!this.apply(reduce(this.nav, { name: "paste", text }, this.env))) this.screen.requestRender();
  }

  // ── mouse ─────────────────────────────────────────────────────────────────

  /** A mouse report; `row`/`col` are zero-based inside the panel as drawn by the last `render`. */
  handleMouse(ev: { row: number; col: number; button: string; action: string }): void {
    if (ev.action !== "press" || !this.layout) return;
    const { lw, left, right, body, undo } = this.layout;
    let target: Target | undefined;
    if (ev.row === 0) target = { t: "back" };
    else if (undo && ev.row === undo.row && ev.col >= undo.c0 && ev.col <= undo.c1) target = { t: "undo" };
    else if (ev.row >= 1 && ev.row <= body) {
      const r = ev.row - 1;
      if (lw && ev.col >= 1 && ev.col <= lw) target = left[r];
      else if (ev.col >= (lw ? lw + 2 : 1)) target = right[r];
    }
    if (!this.apply(reduceMouse(this.nav, { button: ev.button, target }, this.env))) this.screen.requestRender();
  }

  /** Run a reducer result; true when the editor closed. */
  private apply(res: { nav: Nav; effects: Effect[] }): boolean {
    this.nav = res.nav;
    for (const e of res.effects) {
      if (e.type === "close") {
        this.screen.close();
        return true;
      }
      if (e.type === "undo") this.undo();
      else if (e.type === "loadJudges") this.loadJudges();
      else this.commit(e.change);
    }
    // The judge list is asked for once, when the cursor first reaches its section. Here, where the
    // state changes, and never while drawing: a failed listing is retried only on request.
    if (this.judgeList.status === "unasked" && this.current().kind === "judge") this.loadJudges();
    return false;
  }
}

/** The editor's entry points as the host calls them. */
export interface GuardedView {
  render(width: number): string[];
  handleInput(data: string): void;
  paste(text: string): void;
  handleMouse(ev: { row: number; col: number; button: string; action: string }): void;
}

/**
 * Last line of defence between the editor and the host: an exception from any entry point is reported
 * once through `onError` (which closes the editor) and never reaches omp's input or paint loop. After
 * that the view is inert, so a broken editor cannot trap the keyboard.
 */
export function guardView(view: GuardedView, onError: (err: unknown) => void): GuardedView {
  let dead = false;
  const run = <T>(fn: () => T, fallback: T): T => {
    if (dead) return fallback;
    try {
      return fn();
    } catch (err) {
      dead = true;
      onError(err);
      return fallback;
    }
  };
  return {
    render: (width) => run(() => view.render(width), []),
    handleInput: (data) => run(() => view.handleInput(data), undefined),
    paste: (text) => run(() => view.paste(text), undefined),
    handleMouse: (ev) => run(() => view.handleMouse(ev), undefined),
  };
}
