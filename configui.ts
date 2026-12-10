// Interactive editor behind `/router models`: a two-pane panel in the style of omp's /model
// selector. Left: tiers and settings groups. Right: the selected group's settings, or a searchable
// model picker. Every change is written to the user config immediately.
// Pure module: the host (config persistence, model catalog, judge list) and theme are injected.

import type { AutorouterConfig, TierConfig } from "./config.ts";
import { DEFAULT_CONFIG, tierNameError } from "./config.ts";
import type { Act, Effect, Env, ItemActs, Nav, Target } from "./configfsm.ts";
import { initialNav, parseKey, reduce, reduceMouse, tokenize } from "./configfsm.ts";
import type { CatalogModel, ModelFacade } from "./models.ts";
import { buildPool, effectiveThinking, modelKey, price, resolveTier } from "./models.ts";
import type { Row, Seg } from "./report.ts";
import { cells, clip, fitRow, graphemes, glyphWidth, pad, paint, seg, tierToken } from "./report.ts";
import { fmtContext } from "./reports.ts";
import type { ChipTheme } from "./statusbar.ts";
import { errorMessage } from "./textutil.ts";
import type { ThinkingLevel } from "./types.ts";
import { EFFORTS } from "./types.ts";

export type UiChange =
  | { kind: "set"; path: string; value: unknown }
  | { kind: "unset"; path: string }
  | { kind: "addTier"; name: string }
  | { kind: "renameTier"; index: number; name: string }
  | { kind: "deleteTier"; index: number }
  /** Swap a tier with its neighbour: dir 1 = more capable (later), -1 = less capable. */
  | { kind: "moveTier"; index: number; dir: -1 | 1 }
  /** Edit one tier in the user config (materialized from the effective tiers on first edit). */
  | {
      kind: "tier";
      index: number;
      patch: { model?: string[]; thinking?: ThinkingLevel; criteria?: string; select?: Partial<TierConfig["select"]> };
    };

export interface ConfigUiHost {
  cfg(): AutorouterConfig;
  catalog(): readonly CatalogModel[];
  facade(): ModelFacade;
  currentKey(): string;
  judges(): Promise<Array<{ id: string; api?: string }>>;
  judgeStatus(): { answeredBy?: string; error?: string };
  /** Persist + reload. Returns a message to show (validation warning) or undefined. */
  apply(change: UiChange): string | undefined;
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
  level === "default" || level === "auto" ? "muted" : `thinking${level[0].toUpperCase()}${level.slice(1)}`;

interface Item extends ItemActs {
  label: string;
  value: Seg[];
  help?: string;
}

const change = (c: UiChange): Act => ({ type: "change", change: c });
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

export class ConfigUi {
  private nav: Nav = initialNav();
  private judges: Array<{ id: string; api?: string }> | undefined;
  private judgesError: string | undefined;
  private judgesLoading = false;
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
    private readonly size: () => { columns: number; rows: number },
    private readonly requestRender: () => void,
    private readonly close: () => void,
  ) {}

  // ── structure ─────────────────────────────────────────────────────────────

  private sections(): Section[] {
    return [
      ...this.host.cfg().tiers.map((_, index): Section => ({ kind: "tier", index })),
      { kind: "add" },
      ...GROUPS.map((g) => g.section),
    ];
  }

  private current(): Section {
    const s = this.sections();
    return s[Math.min(this.nav.section, s.length - 1)];
  }

  private commit(c: UiChange): void {
    const before = this.host.cfg().tiers.length;
    let warn: string | undefined;
    const depth = this.host.undoDepth();
    try {
      warn = this.host.apply(c);
    } catch (err) {
      // The config file could not be read or written (hand-edited into invalid JSON, read-only, disk full).
      this.message = { text: `not saved: ${errorMessage(err)}`, tone: "error" };
      return;
    }
    if (!warn) this.followTierChange(c, before);
    // Counted from the host's own history: a refused or no-op change (moving the top tier up) saved nothing.
    if (this.host.undoDepth() > depth) this.changes++;
    this.message = warn ? { text: warn, tone: "warning" } : undefined;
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
      item: Math.max(0, Math.min(this.nav.item, items - 1)),
      focus:
        section !== this.nav.section || this.sections()[section]?.kind !== kindBefore ? "sections" : this.nav.focus,
    };
  }

  /** Keep the cursor on the tier an edit created, moved or removed. */
  private followTierChange(c: UiChange, before: number): void {
    const n = this.host.cfg().tiers.length;
    if (c.kind === "addTier" && n > before) {
      this.nav = { ...this.nav, section: n - 1, focus: "items", item: 1 };
    } else if (c.kind === "moveTier") {
      this.nav = { ...this.nav, section: Math.max(0, Math.min(n - 1, c.index + c.dir)) };
    } else if (c.kind === "deleteTier") {
      this.nav = { ...this.nav, section: Math.max(0, Math.min(n - 1, this.nav.section)), focus: "sections", item: 0 };
    }
  }

  private toggle(label: string, path: string, get: () => boolean, help?: string): Item {
    const act = setAct(path, !get());
    return { label, value: [onOff(get())], help, enter: act, adjust: () => act, reset: unsetAct(path) };
  }

  private ladder(
    label: string,
    path: string,
    list: readonly number[],
    get: () => number,
    fmt: (n: number) => string,
    help?: string,
  ): Item {
    const v = get();
    return {
      label,
      value: [seg(fmt(v), v ? "accent" : "dim")],
      help,
      adjust: (d) => setAct(path, step(list, get(), d)),
      reset: unsetAct(path),
    };
  }

  private choice<T extends string>(
    label: string,
    path: string,
    options: readonly T[],
    get: () => T,
    help?: string,
  ): Item {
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
      this.ladder(
        "Max cost",
        "models.maxCost",
        COST_LADDER,
        () => m.maxCost,
        (n) => (n ? `$${n}/Mtok` : "no cap"),
        "Pool-wide ceiling. Shrinks the pool, so tiers spread over fewer models; prefer a per-tier cap.",
      ),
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
    if (this.judgesError !== undefined)
      items.push({
        label: "unavailable",
        value: [seg(this.judgesError, "error")],
        help: "omp could not list its judge models. ⏎ asks again.",
        enter: { type: "reloadJudges" },
      });
    else if (this.judges === undefined)
      items.push({ label: "loading…", value: [seg("asking omp for judge models", "dim")] });
    for (const j of this.judges ?? []) {
      const on = sel.includes(j.id);
      items.push({
        label: j.id,
        value: [seg(on ? "● selected" : "○", on ? "success" : "dim"), seg(j.api ? `  ${j.api}` : "", "dim")],
        help: "Enter: classify with this judge. Prepend it to the list in the config file for fallbacks.",
        enter: setAct("evaluator.omp.model", [j.id]),
      });
    }
    items.push(
      this.ladder(
        "Timeout",
        "evaluator.omp.timeoutMs",
        TIMEOUT_LADDER,
        () => e.timeoutMs,
        (n) => `${n}ms`,
        "Startup of the judge gateway counts against this.",
      ),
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
          setAct(
            "routing.minConfidence",
            Math.max(0, Math.min(1, Math.round((r.minConfidence + d * 0.05) * 100) / 100)),
          ),
        reset: unsetAct("routing.minConfidence"),
      },
      this.choice(
        "Uncertain",
        "routing.onUncertain",
        ["default", "keep", "escalate"] as const,
        () => r.onUncertain,
        "Below the confidence: use the default tier, keep the current model, or go one tier up.",
      ),
      this.choice(
        "No judge",
        "routing.onUnavailable",
        ["keep", "default"] as const,
        () => r.onUnavailable,
        "When no judge answers: keep the current model or use the default tier.",
      ),
      this.choice(
        "Default tier",
        "routing.defaultTier",
        names,
        () => r.defaultTier,
        "Tier used by the `default` policies.",
      ),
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
      this.ladder(
        "Min samples",
        "learning.minSamples",
        SAMPLES_LADDER,
        () => l.minSamples,
        (n) => `${n}`,
        "Outcomes a tier needs before learning moves its bias.",
      ),
      this.ladder(
        "Explore",
        "learning.exploreRate",
        EXPLORE_LADDER,
        () => l.exploreRate,
        (n) => (n ? `${Math.round(n * 100)}%` : "off"),
        "Occasionally route to a neighbouring tier to test the boundaries.",
      ),
    ];
  }

  private itemsFor(section: number): Item[] {
    const all = this.sections();
    const s = all[Math.min(section, all.length - 1)];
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
        // Once per editor: a failed listing is shown and retried only on request, never on repaint.
        if (this.judges === undefined && this.judgesError === undefined && !this.judgesLoading) this.loadJudges();
        return this.judgeItems();
      case "policy":
        return this.policyItems();
      case "learning":
        return this.learningItems();
    }
  }

  private loadJudges(): void {
    if (this.judgesLoading) return;
    this.judgesLoading = true;
    this.judgesError = undefined;
    Promise.resolve()
      .then(() => this.host.judges())
      .then((j) => {
        this.judges = j;
      })
      .catch((err: unknown) => {
        this.judgesError = errorMessage(err);
        this.judges = undefined;
      })
      .finally(() => {
        this.judgesLoading = false;
        this.requestRender();
      });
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
    const keyW = Math.min(44, Math.max(...all.map((m) => cells(modelKey(m))), 10));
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
          price(m) === 0 ? seg("  free      ", "success") : seg(`  $${price(m)}`.padEnd(12), "muted"),
          seg(`${fmtContext(m.contextWindow).padStart(5)}  `, "dim"),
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
    this.requestRender();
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
        const tone = tierToken(s.index, cfg.tiers.length);
        const m = resolveTier(t, s.index, cfg, facade, pool).model;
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
    const cur = Math.min(this.nav.item, Math.max(0, items.length - 1));
    const rows: Row[] = [];
    if (s.kind === "tier") {
      const t = cfg.tiers[s.index];
      rows.push(
        [seg(` ◈ ${t.name}`, tierToken(s.index, cfg.tiers.length)), seg("  tier", "dim")],
        [seg(` ${t.criteria}`, "dim")],
      );
      rows.push(this.previewRow(t, s.index));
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
    const start = Math.max(0, Math.min(cur - Math.floor(room / 2), items.length - room));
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
    const res = resolveTier(t, index, cfg, this.host.facade());
    const m = res.model;
    if (!m) return [seg(" resolves to ", "dim"), seg("nothing", "error"), seg(`  ${res.tried.join(", ")}`, "dim")];
    const thinking = cfg.models.clampThinking ? effectiveThinking(t.thinking, m) : t.thinking;
    return [
      seg(" resolves to ", "dim"),
      seg(modelKey(m), "accent"),
      seg(price(m) === 0 ? "  free" : `  $${price(m)}/Mtok`, price(m) === 0 ? "success" : "muted"),
      seg(`  ${fmtContext(m.contextWindow)} ctx  thinking ${thinking}`, "dim"),
    ];
  }

  private editorRows(w: number, h: number): Row[] {
    const index = this.nav.section;
    const cfg = this.host.cfg();
    const t = cfg.tiers[index];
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
    const first = Math.max(0, Math.min(caretLine - Math.floor(avail / 2), lines.length - avail));
    lines.slice(first, first + avail).forEach(([from, to], k) => {
      if (first + k !== caretLine) {
        rows.push([seg(` ${glyphs.slice(from, to).join("")}`)]);
        return;
      }
      const at = Math.max(from, Math.min(cursor, to));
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
    const entries = this.pickerEntries(this.nav);
    const cursor = Math.min(p.cursor, Math.max(0, entries.length - 1));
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
    const start = Math.max(0, Math.min(cursor - Math.floor(room / 2), entries.length - room));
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
    const { rows: termRows } = this.size();
    const W = Math.max(20, width);
    const H = Math.max(10, Math.min(termRows - 4, 22));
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
      const from = Math.max(0, Math.min(this.leftSelRow - Math.floor(body / 2), lrows.length - body));
      lrows = lrows.slice(from, from + body);
      leftHits.splice(0, leftHits.length, ...leftHits.slice(from, from + body));
    }
    let rrows =
      narrow && this.nav.focus === "sections" ? this.leftRows(rw, rightHits) : this.rightRows(rw, body, rightHits);
    if (rrows.length > body && narrow && this.nav.focus === "sections") {
      const from = Math.max(0, Math.min(this.leftSelRow - Math.floor(body / 2), rrows.length - body));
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
    if (!this.apply(reduce(this.nav, { name: "paste", text }, this.env))) this.requestRender();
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
    if (!this.apply(reduceMouse(this.nav, { button: ev.button, target }, this.env))) this.requestRender();
  }

  /** Run a reducer result; true when the editor closed. */
  private apply(res: { nav: Nav; effects: Effect[] }): boolean {
    this.nav = res.nav;
    for (const e of res.effects) {
      if (e.type === "close") {
        this.close();
        return true;
      }
      if (e.type === "undo") this.undo();
      else if (e.type === "reloadJudges") this.loadJudges();
      else this.commit(e.change);
    }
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
