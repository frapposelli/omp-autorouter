// Configuration: the schema and its defaults, deep merge, validation, dotted-path edits.
// Reading and writing the file is src/infra/configfile.ts.

import { clamp } from "./numbers.ts";
import { isRecord } from "./textutil.ts";
import type { ThinkingLevel } from "./types.ts";
import { isThinkingLevel } from "./types.ts";

/** Per-tier constraints applied to the model pool before an `auto` pick. */
export interface TierSelect {
  /** Globs on "provider/id" (`*` wildcard); empty = everything in the pool. */
  include: string[];
  exclude: string[];
  /** Minimum context window (tokens); 0 = no minimum. */
  minContext: number;
  /** Max blended price (input+output USD per 1M tokens); 0 = no cap. */
  maxCost: number;
  requireReasoning: boolean;
  /** position: spread tiers across the capability ranking; cheapest/best: ends of the filtered pool. */
  prefer: "position" | "cheapest" | "best";
}

export interface TierConfig {
  /** Stable tier id the classifier chooses between. Array order = ascending capability. */
  name: string;
  /**
   * Candidates tried in order; the first that resolves to an available (authenticated) model wins.
   * Each is a ctx.models.resolve() spec ("provider/id", bare id, role alias "@slow") or "auto"
   * (pick from the omp model pool by capability rank). A plain string is accepted in the file.
   */
  model: string[];
  select: TierSelect;
  thinking: ThinkingLevel;
  /** Rubric text shown to the classifier for this tier. */
  criteria: string;
}

/** One edit to the configuration, as the editor and `/router config` produce it and the router applies it. */
export type ConfigChange =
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
      patch: { model?: string[]; thinking?: ThinkingLevel; criteria?: string; select?: Partial<TierSelect> };
    };

export interface AutorouterConfig {
  enabled: boolean;
  evaluator: {
    historyMessages: number;
    omp: {
      /** Ordered selectors: "provider/id" of a judge model, or "@role" (expands the role + its fallback chain). */
      model: string[];
      timeoutMs: number;
      stateChars: number;
    };
    cache: { ttlMs: number; maxEntries: number };
  };
  tiers: TierConfig[];
  /** The pool `auto` tiers choose from: omp's authenticated models (ctx.models.list()). */
  models: {
    include: string[];
    exclude: string[];
    /** Max blended price (input+output USD per 1M tokens) for any auto pick; 0 = no cap. */
    maxCost: number;
    /** Keep only the newest revision per provider model family (drops dated snapshots/older versions). */
    latestOnly: boolean;
    /** Map each tier's thinking level onto the efforts the chosen model supports. */
    clampThinking: boolean;
  };
  routing: {
    /** Global floor on classifier confidence, combined (max) with per-tier learned gates. */
    minConfidence: number;
    /** Below-gate decision: keep current model, use defaultTier, or escalate one tier up. */
    onUncertain: "keep" | "default" | "escalate";
    /** Classifier unavailable / errored: keep current model or switch to defaultTier. */
    onUnavailable: "keep" | "default";
    defaultTier: string;
    dedupeMs: number;
    routeWhileStreaming: boolean;
    notify: boolean;
    /**
     * Classify and log every decision (and show what would happen) but never switch models or
     * thinking. Learning ignores dry-run turns: nothing was routed.
     */
    dryRun: boolean;
    /** Regex sources; prompts matching any are never routed. */
    skipPatterns: string[];
    /** Minimum prompt length (chars) worth classifying; shorter prompts keep the current model. */
    minPromptChars: number;
    routeSubagents: {
      enabled: boolean;
      /** Spawns by the model role they came from, and by agent name: the tier, model or `@role` to use. A Map, because the keys come from a file. */
      byRole: ReadonlyMap<string, string>;
      byAgentName: ReadonlyMap<string, string>;
      /**
       * Classify each `task` subagent's own assignment with the judge and spawn it on that tier's model,
       * so a long task split into steps gets a model per step. Explicit per-call models and the
       * byRole/byAgentName mappings take precedence; spawns with no task text are left unchanged.
       */
      classify: boolean;
    };
  };
  learning: {
    enabled: boolean;
    lr: number;
    gateLr: number;
    maxBias: number;
    maxGate: number;
    minSamples: number;
    /** Penalty when the user manually switches away from the routed model before the next prompt. */
    overrideNegativeWeight: number;
    /** Logged when the routed model needs a provider auto-retry during the turn. Statistics only: it moves no bias or gate. */
    retryNegativeWeight: number;
    /** Reward for a turn that ends without either penalty. Moves no bias; lets a raised gate decay (gateLr·weight/2 per turn). */
    autoPositiveWeight: number;
    /**
     * Off by default. After each routed turn, ask the omp judge model whether the answer was
     * adequate for the task; "insufficient" shifts bias to the tier above, "overkill" to the tier below, "adequate" only decays the gate. Costs one
     * extra judge call per routed turn and sends the redacted prompt and answer excerpt to the judge.
     */
    judgeScoring: boolean;
    judgeWeight: number;
    /** Max characters of the final answer sent to the judge. */
    judgeAnswerChars: number;
    exploreRate: number;
    /** Weight of a verification result (see `verify`): a failure shifts bias to the tier above, a pass decays the gate. */
    verifyWeight: number;
  };
  /**
   * Objective checks (tests, lint, build) run when the main agent is about to stop after a routed turn.
   * A failure is fed back to the agent as a continuation and to the learner as a quality signal; after
   * `escalateAfter` failures the session moves one tier up before the next attempt.
   */
  verify: {
    enabled: boolean;
    /** Shell commands run in order with `sh -c` in the session's working directory; the first failure stops the pass. */
    commands: string[];
    /** Per command. */
    timeoutMs: number;
    /** Verification passes per routed prompt, the first included; after the last failure the agent is allowed to stop. */
    maxAttempts: number;
    /** Failures (for one routed prompt) after which the next attempt runs one tier higher; 0 never escalates. */
    escalateAfter: number;
    /** Only verify when the run edited files (edit, write, ast_edit or a task subagent); off verifies every stop. */
    onlyAfterEdits: boolean;
    /** Tail of a failing command's output handed to the agent. */
    outputChars: number;
  };
  /**
   * Per-model circuit breaker: a model that fails `failureThreshold` times in a row (provider retry
   * or fallback while the session is on the model the router picked, or a refused switch) is skipped
   * for `cooldownMs`; tiers then use their next candidate or the nearest model in the pool.
   * After the cooldown one trial switch is allowed: success closes the circuit, failure reopens it.
   */
  circuitBreaker: { enabled: boolean; failureThreshold: number; cooldownMs: number };
  logging: {
    decisions: boolean;
    promptExcerpts: boolean;
    excerptChars: number;
    /** The decision log moves to decisions.jsonl.1 once it passes this size (one older file is kept). */ maxBytes: number;
  };
  backtest: { maxLive: number; concurrency: number };
}

/** Bump when the classifier rubric/question shape changes; part of cache keys + decision logs. */
export const RUBRIC_VERSION = 1;

/** A tier's `select` when the file says nothing: no filters, spread by position. */
export function defaultSelect(): TierSelect {
  return { include: [], exclude: [], minContext: 0, maxCost: 0, requireReasoning: false, prefer: "position" };
}

export const DEFAULT_CONFIG: AutorouterConfig = {
  enabled: true,
  evaluator: {
    historyMessages: 6,
    omp: { model: ["@judge"], timeoutMs: 4000, stateChars: 12000 },
    cache: { ttlMs: 300_000, maxEntries: 256 },
  },
  tiers: [
    {
      name: "simple",
      model: ["auto"],
      select: defaultSelect(),
      thinking: "off",
      criteria:
        "Mechanical, low-risk work with an obvious path: typo/format/rename edits, single-file lookups, " +
        "explaining a small snippet, running a known command, trivial config tweaks, short factual questions.",
    },
    {
      name: "standard",
      model: ["auto"],
      select: defaultSelect(),
      thinking: "low",
      criteria:
        "Bounded engineering work with a clear goal: implementing a scoped feature, writing or fixing tests, " +
        "code review, refactors across a few files, bugs with a known or easily located cause, routine debugging.",
    },
    {
      name: "complex",
      model: ["auto"],
      select: { ...defaultSelect(), requireReasoning: true },
      thinking: "high",
      criteria:
        "Open-ended or high-stakes reasoning: unknown root causes, concurrency/race analysis or proofs, " +
        "architecture or migration design, security design/review, performance investigations, cross-cutting " +
        "multi-system changes, ambiguous requirements needing tradeoff analysis — even when the prompt is short.",
    },
  ],
  models: { include: [], exclude: [], maxCost: 0, latestOnly: true, clampThinking: true },
  routing: {
    minConfidence: 0.5,
    onUncertain: "default",
    onUnavailable: "keep",
    defaultTier: "standard",
    dedupeMs: 10_000,
    routeWhileStreaming: false,
    notify: false,
    dryRun: false,
    skipPatterns: [],
    minPromptChars: 1,
    routeSubagents: { enabled: false, byRole: new Map(), byAgentName: new Map(), classify: false },
  },
  learning: {
    enabled: true,
    lr: 0.05,
    gateLr: 0.02,
    maxBias: 1.5,
    maxGate: 0.95,
    minSamples: 5,
    overrideNegativeWeight: 0.5,
    retryNegativeWeight: 0.2,
    autoPositiveWeight: 0.1,
    judgeScoring: false,
    judgeWeight: 0.5,
    judgeAnswerChars: 3000,
    exploreRate: 0,
    verifyWeight: 0.5,
  },
  verify: {
    enabled: false,
    commands: [],
    timeoutMs: 600_000,
    maxAttempts: 3,
    escalateAfter: 2,
    onlyAfterEdits: true,
    outputChars: 4000,
  },
  circuitBreaker: { enabled: true, failureThreshold: 3, cooldownMs: 120_000 },
  logging: { decisions: true, promptExcerpts: false, excerptChars: 400, maxBytes: 20_000_000 },
  backtest: { maxLive: 200, concurrency: 2 },
};

/** Objects merge recursively; arrays and scalars from `over` replace `base`. */
function deepMerge(base: unknown, over: unknown): unknown {
  if (!isRecord(base) || !isRecord(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

/** One thing validation found in a config, and what it did about it. */
export interface ConfigWarning {
  /** The setting, as it would be written for `/router config set` ("routing.minConfidence", "tiers[2].select"); "" for the file as a whole. */
  path: string;
  /** What is wrong and what was done, without the path. */
  message: string;
  /**
   * What the file says was thrown away as a whole (a section, a tier, the tier list) rather than one
   * value adjusted. An edit that would cause one is refused, because the file would stop meaning what it says.
   */
  fatal: boolean;
}

/** A warning as one line. */
export function warningText(w: ConfigWarning): string {
  return w.path ? `${w.path}: ${w.message}` : w.message;
}

/** What became of a `ConfigChange`. */
export type ChangeResult =
  /** Written and loaded; `warnings` are those about the edited section. */
  | { status: "saved"; warnings: ConfigWarning[] }
  /** Nothing was written; `why` is for the user. */
  | { status: "refused"; why: string }
  /** There was nothing to do (a tier renamed to its own name, the top tier moved up). */
  | { status: "unchanged" };

const adjusted = (path: string, message: string): ConfigWarning => ({ path, message, fatal: false });
const discarded = (path: string, message: string): ConfigWarning => ({ path, message, fatal: true });

/** `v` when it is a number within `[min, max]`; clamped into it, or `fallback` when it is no number, with a warning. */
function clampNum(
  warnings: ConfigWarning[],
  where: string,
  v: unknown,
  { min, max, fallback }: { min: number; max: number; fallback: number },
): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    warnings.push(adjusted(where, `expected number, using ${fallback}`));
    return fallback;
  }
  if (v < min || v > max) {
    const c = clamp(v, min, max);
    warnings.push(adjusted(where, `${v} out of range [${min}, ${max}], clamped to ${c}`));
    return c;
  }
  return v;
}

function stringList(warnings: ConfigWarning[], where: string, v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    warnings.push(adjusted(where, "expected an array of strings, ignored"));
    return [];
  }
  return v;
}

/**
 * A mapping from names to what to use for them: an object in the config file, a Map once validated
 * (and when validated again). Entries whose value is not a non-empty string are dropped with a warning.
 */
function routeMap(warnings: ConfigWarning[], where: string, v: unknown): ReadonlyMap<string, string> {
  if (v === undefined) return new Map();
  const entries = v instanceof Map ? [...v] : isRecord(v) ? Object.entries(v) : undefined;
  if (!entries) {
    warnings.push(adjusted(where, "expected an object of names to tiers, models or roles, ignored"));
    return new Map();
  }
  const kept = new Map<string, string>();
  for (const [name, target] of entries) {
    if (typeof name === "string" && typeof target === "string" && target.trim()) kept.set(name, target);
    else warnings.push(adjusted(`${where}.${String(name)}`, "expected a tier, model or role name, dropped"));
  }
  return kept;
}

/** Longest criteria text kept: it is sent to the judge with every classification. */
export const MAX_CRITERIA_CHARS = 2000;

/** `(a+)+`, `(.*)*`, `(x|y+){2,}`: a group that contains a repetition and is itself repeated. */
const NESTED_REPEAT =
  /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*]|\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\{\d+,\d*\}/;

function boundedCriteria(warnings: ConfigWarning[], index: number, raw: unknown, name: string): string {
  const text = typeof raw === "string" && raw.trim() ? raw.trim() : `Tier ${name}.`;
  if (text.length <= MAX_CRITERIA_CHARS) return text;
  warnings.push(
    adjusted(`tiers[${index}].criteria`, `${text.length} characters, cut to ${MAX_CRITERIA_CHARS} ("${name}")`),
  );
  return text.slice(0, MAX_CRITERIA_CHARS);
}

function validateSelect(warnings: ConfigWarning[], where: string, v: unknown): TierSelect {
  const s = isRecord(v) ? v : {};
  if (v !== undefined && !isRecord(v)) warnings.push(adjusted(where, "expected an object, ignored"));
  const d = defaultSelect();
  const prefer = s.prefer === undefined ? d.prefer : s.prefer;
  if (prefer !== "position" && prefer !== "cheapest" && prefer !== "best")
    warnings.push(adjusted(`${where}.prefer`, `unknown ${JSON.stringify(prefer)}, using "${d.prefer}"`));
  return {
    include: stringList(warnings, `${where}.include`, s.include),
    exclude: stringList(warnings, `${where}.exclude`, s.exclude),
    minContext:
      s.minContext === undefined
        ? d.minContext
        : clampNum(warnings, `${where}.minContext`, s.minContext, { min: 0, max: 100_000_000, fallback: d.minContext }),
    maxCost:
      s.maxCost === undefined
        ? d.maxCost
        : clampNum(warnings, `${where}.maxCost`, s.maxCost, { min: 0, max: 1_000_000, fallback: d.maxCost }),
    requireReasoning: s.requireReasoning === true,
    prefer: prefer === "position" || prefer === "cheapest" || prefer === "best" ? prefer : d.prefer,
  };
}

/**
 * A section that must be an object but is not (`"routing": null`, `"evaluator": 5`) goes back to its
 * defaults with a warning, so the checks below can read every setting.
 */
function repairSections(target: object, schema: object, where: string, warnings: ConfigWarning[]): void {
  for (const [key, def] of Object.entries(schema)) {
    if (!isRecord(def)) continue;
    const at = where ? `${where}.${key}` : key;
    const value: unknown = Reflect.get(target, key);
    if (!isRecord(value)) {
      if (value !== undefined) warnings.push(discarded(at, "expected an object, using defaults"));
      Reflect.set(target, key, structuredClone(def));
    } else repairSections(value, def, at, warnings);
  }
}

/**
 * The config a user's content makes: `user` (the parsed config file, or anything at all) over the
 * defaults, every setting checked and normalized. Never throws; what is invalid reverts to the default
 * with a warning.
 */
export function validateConfig(user: unknown): { config: AutorouterConfig; warnings: ConfigWarning[] } {
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), isRecord(user) ? user : {});
  const w = unknownKeyWarnings(merged);
  if (!isRecord(user)) w.push(discarded("", "the config is not a JSON object, using the defaults"));
  const d = DEFAULT_CONFIG;
  // `merged` has the shape of a config wherever `user` agreed with the defaults; `repairSections` makes
  // it so everywhere else before anything below reads a setting.
  const c = merged as AutorouterConfig;
  repairSections(c, d, "", w);

  c.enabled = c.enabled !== false;
  c.evaluator.historyMessages = Math.floor(
    clampNum(w, "evaluator.historyMessages", c.evaluator.historyMessages, {
      min: 0,
      max: 8,
      fallback: d.evaluator.historyMessages,
    }),
  );
  const om = c.evaluator.omp;
  const rawSel: unknown = om.model;
  om.model = (Array.isArray(rawSel) ? rawSel : [rawSel])
    .filter((s): s is string => typeof s === "string" && s.trim() !== "")
    .map((s) => s.trim());
  if (!om.model.length) {
    w.push(adjusted("evaluator.omp.model", 'empty, using ["@judge"]'));
    om.model = ["@judge"];
  }
  // 0 would mean "no deadline": a hung gateway would then hold every prompt up to the host's handler budget.
  om.timeoutMs = clampNum(w, "evaluator.omp.timeoutMs", om.timeoutMs, {
    min: 250,
    max: 25_000,
    fallback: d.evaluator.omp.timeoutMs,
  });
  om.stateChars = Math.floor(
    clampNum(w, "evaluator.omp.stateChars", om.stateChars, {
      min: 500,
      max: 200_000,
      fallback: d.evaluator.omp.stateChars,
    }),
  );
  c.evaluator.cache.ttlMs = clampNum(w, "evaluator.cache.ttlMs", c.evaluator.cache.ttlMs, {
    min: 0,
    max: 86_400_000,
    fallback: d.evaluator.cache.ttlMs,
  });
  c.evaluator.cache.maxEntries = Math.floor(
    clampNum(w, "evaluator.cache.maxEntries", c.evaluator.cache.maxEntries, {
      min: 0,
      max: 100_000,
      fallback: d.evaluator.cache.maxEntries,
    }),
  );

  // Tiers: need >=2 well-formed, uniquely named entries, else defaults.
  const tiers: TierConfig[] = [];
  if (Array.isArray(c.tiers)) {
    for (const [i, t] of c.tiers.entries()) {
      const problem = tierNameProblem(
        isRecord(t) ? t.name : undefined,
        tiers.map((x) => x.name),
      );
      if (!isRecord(t) || typeof t.name !== "string" || problem?.kind === "invalid") {
        w.push(discarded(`tiers[${i}]`, "missing/invalid name, skipped"));
        continue;
      }
      if (problem?.kind === "reserved") {
        w.push(discarded(`tiers[${i}]`, `"${t.name}" is a reserved name, skipped`));
        continue;
      }
      if (problem?.kind === "duplicate") {
        w.push(discarded(`tiers[${i}]`, `duplicate name "${t.name}", skipped`));
        continue;
      }
      const rawModel: unknown = t.model;
      const candidates = (Array.isArray(rawModel) ? rawModel : [rawModel])
        .filter((m): m is string => typeof m === "string" && m.trim() !== "")
        .map((m) => m.trim());
      if (!candidates.length) {
        w.push(discarded(`tiers[${i}]`, `"${t.name}" has no model (use "auto", a spec, or a list), skipped`));
        continue;
      }
      const thinking = isThinkingLevel(t.thinking) ? t.thinking : "default";
      if (t.thinking !== undefined && thinking !== t.thinking)
        w.push(adjusted(`tiers[${i}].thinking`, `unknown "${String(t.thinking)}", using "default" ("${t.name}")`));
      tiers.push({
        name: t.name,
        model: candidates,
        select: validateSelect(w, `tiers[${i}].select`, t.select),
        thinking: thinking,
        criteria: boundedCriteria(w, i, t.criteria, t.name),
      });
    }
  }
  if (tiers.length < 2) {
    w.push(discarded("tiers", "need at least 2 valid tiers, using defaults"));
    c.tiers = structuredClone(d.tiers);
  } else {
    c.tiers = tiers;
  }

  const mp = c.models;
  mp.include = stringList(w, "models.include", mp.include);
  mp.exclude = stringList(w, "models.exclude", mp.exclude);
  mp.maxCost = clampNum(w, "models.maxCost", mp.maxCost, { min: 0, max: 1_000_000, fallback: d.models.maxCost });
  mp.latestOnly = mp.latestOnly !== false;
  mp.clampThinking = mp.clampThinking !== false;
  const r = c.routing;
  r.minConfidence = clampNum(w, "routing.minConfidence", r.minConfidence, {
    min: 0,
    max: 1,
    fallback: d.routing.minConfidence,
  });
  if (!["keep", "default", "escalate"].includes(r.onUncertain)) {
    w.push(adjusted("routing.onUncertain", `unknown "${r.onUncertain}", using "default"`));
    r.onUncertain = "default";
  }
  if (!["keep", "default"].includes(r.onUnavailable)) {
    w.push(adjusted("routing.onUnavailable", `unknown "${r.onUnavailable}", using "keep"`));
    r.onUnavailable = "keep";
  }
  if (!c.tiers.some((t) => t.name === r.defaultTier)) {
    const fb = c.tiers[Math.floor((c.tiers.length - 1) / 2)]?.name ?? d.routing.defaultTier;
    w.push(adjusted("routing.defaultTier", `"${r.defaultTier}" is not a tier, using "${fb}"`));
    r.defaultTier = fb;
  }
  r.dedupeMs = clampNum(w, "routing.dedupeMs", r.dedupeMs, { min: 0, max: 600_000, fallback: d.routing.dedupeMs });
  r.minPromptChars = Math.floor(
    clampNum(w, "routing.minPromptChars", r.minPromptChars, {
      min: 0,
      max: 100_000,
      fallback: d.routing.minPromptChars,
    }),
  );
  r.routeWhileStreaming = r.routeWhileStreaming === true;
  r.notify = r.notify === true;
  r.dryRun = r.dryRun === true;
  r.skipPatterns = (Array.isArray(r.skipPatterns) ? r.skipPatterns : []).filter((p, i) => {
    try {
      new RegExp(String(p));
      if (NESTED_REPEAT.test(String(p))) {
        w.push(
          adjusted(
            `routing.skipPatterns[${i}]`,
            `"${String(p)}" repeats a repeated group (can take exponential time), dropped`,
          ),
        );
        return false;
      }
      return true;
    } catch {
      w.push(adjusted(`routing.skipPatterns[${i}]`, "invalid regex, dropped"));
      return false;
    }
  });
  const rs = r.routeSubagents;
  rs.enabled = rs.enabled === true;
  rs.byRole = routeMap(w, "routing.routeSubagents.byRole", rs.byRole);
  rs.byAgentName = routeMap(w, "routing.routeSubagents.byAgentName", rs.byAgentName);
  rs.classify = rs.classify === true;

  const l = c.learning;
  l.enabled = l.enabled !== false;
  l.lr = clampNum(w, "learning.lr", l.lr, { min: 0, max: 1, fallback: d.learning.lr });
  l.gateLr = clampNum(w, "learning.gateLr", l.gateLr, { min: 0, max: 1, fallback: d.learning.gateLr });
  l.maxBias = clampNum(w, "learning.maxBias", l.maxBias, { min: 0, max: 10, fallback: d.learning.maxBias });
  l.maxGate = clampNum(w, "learning.maxGate", l.maxGate, { min: 0, max: 1, fallback: d.learning.maxGate });
  l.minSamples = Math.floor(
    clampNum(w, "learning.minSamples", l.minSamples, { min: 0, max: 10_000, fallback: d.learning.minSamples }),
  );
  l.overrideNegativeWeight = clampNum(w, "learning.overrideNegativeWeight", l.overrideNegativeWeight, {
    min: 0,
    max: 1,
    fallback: d.learning.overrideNegativeWeight,
  });
  l.retryNegativeWeight = clampNum(w, "learning.retryNegativeWeight", l.retryNegativeWeight, {
    min: 0,
    max: 1,
    fallback: d.learning.retryNegativeWeight,
  });
  l.autoPositiveWeight = clampNum(w, "learning.autoPositiveWeight", l.autoPositiveWeight, {
    min: 0,
    max: 1,
    fallback: d.learning.autoPositiveWeight,
  });
  l.judgeScoring = l.judgeScoring === true;
  l.judgeWeight = clampNum(w, "learning.judgeWeight", l.judgeWeight, {
    min: 0,
    max: 1,
    fallback: d.learning.judgeWeight,
  });
  l.judgeAnswerChars = Math.floor(
    clampNum(w, "learning.judgeAnswerChars", l.judgeAnswerChars, {
      min: 200,
      max: 20_000,
      fallback: d.learning.judgeAnswerChars,
    }),
  );
  l.exploreRate = clampNum(w, "learning.exploreRate", l.exploreRate, {
    min: 0,
    max: 0.5,
    fallback: d.learning.exploreRate,
  });
  l.verifyWeight = clampNum(w, "learning.verifyWeight", l.verifyWeight, {
    min: 0,
    max: 1,
    fallback: d.learning.verifyWeight,
  });

  const v = c.verify;
  v.enabled = v.enabled === true;
  v.commands = stringList(w, "verify.commands", v.commands)
    .map((x) => x.trim())
    .filter(Boolean);
  if (v.enabled && !v.commands.length)
    w.push(adjusted("verify.enabled", "no verify.commands configured, nothing will run"));
  v.timeoutMs = clampNum(w, "verify.timeoutMs", v.timeoutMs, {
    min: 1000,
    max: 3_600_000,
    fallback: d.verify.timeoutMs,
  });
  v.maxAttempts = Math.floor(
    clampNum(w, "verify.maxAttempts", v.maxAttempts, { min: 1, max: 20, fallback: d.verify.maxAttempts }),
  );
  v.escalateAfter = Math.floor(
    clampNum(w, "verify.escalateAfter", v.escalateAfter, { min: 0, max: 20, fallback: d.verify.escalateAfter }),
  );
  v.onlyAfterEdits = v.onlyAfterEdits !== false;
  v.outputChars = Math.floor(
    clampNum(w, "verify.outputChars", v.outputChars, { min: 200, max: 100_000, fallback: d.verify.outputChars }),
  );

  const cb = c.circuitBreaker;
  cb.enabled = cb.enabled !== false;
  cb.failureThreshold = Math.floor(
    clampNum(w, "circuitBreaker.failureThreshold", cb.failureThreshold, {
      min: 1,
      max: 100,
      fallback: d.circuitBreaker.failureThreshold,
    }),
  );
  cb.cooldownMs = clampNum(w, "circuitBreaker.cooldownMs", cb.cooldownMs, {
    min: 1000,
    max: 86_400_000,
    fallback: d.circuitBreaker.cooldownMs,
  });

  c.logging.decisions = c.logging.decisions !== false;
  c.logging.promptExcerpts = c.logging.promptExcerpts === true;
  c.logging.excerptChars = Math.floor(
    clampNum(w, "logging.excerptChars", c.logging.excerptChars, {
      min: 40,
      max: 20_000,
      fallback: d.logging.excerptChars,
    }),
  );
  c.logging.maxBytes = Math.floor(
    clampNum(w, "logging.maxBytes", c.logging.maxBytes, {
      min: 100_000,
      max: 2_000_000_000,
      fallback: d.logging.maxBytes,
    }),
  );
  c.backtest.maxLive = Math.floor(
    clampNum(w, "backtest.maxLive", c.backtest.maxLive, { min: 1, max: 10_000, fallback: d.backtest.maxLive }),
  );
  c.backtest.concurrency = Math.floor(
    clampNum(w, "backtest.concurrency", c.backtest.concurrency, { min: 1, max: 16, fallback: d.backtest.concurrency }),
  );

  return { config: c, warnings: w };
}

/** Parse a CLI value: JSON when it parses, else the raw string. */
export function parseCliValue(raw: string): unknown {
  const t = raw.trim();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

const SAFE_KEY = /^(?:[A-Za-z_][A-Za-z0-9_-]*|\d+)$/;

function splitPath(dotted: string): string[] {
  const parts = dotted.split(".").filter(Boolean);
  if (!parts.length) throw new Error("empty config path");
  for (const p of parts) {
    if (!SAFE_KEY.test(p) || p === "__proto__" || p === "constructor" || p === "prototype")
      throw new Error(`invalid path segment "${p}"`);
  }
  return parts;
}

export function getPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const p of splitPath(dotted)) {
    if (cur instanceof Map) cur = cur.get(p);
    else if (cur !== null && typeof cur === "object") cur = (cur as Record<string, unknown>)[p];
    else return undefined;
  }
  return cur;
}

export function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = splitPath(dotted);
  const last = parts.pop();
  if (last === undefined) throw new Error("empty config path");
  let cur: Record<string, unknown> = obj;
  for (const [i, p] of parts.entries()) {
    const next = cur[p];
    // A missing container is an array when the segment after it is an index (tiers.0.name), else an object.
    if (next === null || typeof next !== "object") cur[p] = /^\d+$/.test(parts[i + 1] ?? last) ? [] : {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[last] = value;
}

export function unsetPath(obj: Record<string, unknown>, dotted: string): boolean {
  const parts = splitPath(dotted);
  const last = parts.pop();
  if (last === undefined) throw new Error("empty config path");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, p)) return false;
    cur = (cur as Record<string, unknown>)[p];
  }
  if (cur === null || typeof cur !== "object") return false;
  if (!Object.hasOwn(cur, last)) return false;
  // Removing a list item closes the gap instead of leaving a null that JSON would keep.
  if (Array.isArray(cur)) cur.splice(Number(last), 1);
  else delete (cur as Record<string, unknown>)[last];
  return true;
}

/**
 * Names every JavaScript object already has (`constructor`, `toString`, `valueOf`, …). Tier names key
 * the learning and report tables, where such a name would read or overwrite a built-in.
 */
export function isReservedName(name: string): boolean {
  return name in Object.prototype;
}

/** Letters, digits, - and _, starting with a letter; at most 24 characters. The judge answers with this name. */
const TIER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;

type TierNameProblem = { kind: "invalid" } | { kind: "reserved" } | { kind: "duplicate"; of: string };

/**
 * What is wrong with `name` as a tier name next to the names already `taken`, or undefined when it is
 * fine. The one rule for tier names: the config file and the editor both go through it.
 */
function tierNameProblem(name: unknown, taken: readonly string[]): TierNameProblem | undefined {
  if (typeof name !== "string" || !TIER_NAME.test(name)) return { kind: "invalid" };
  if (isReservedName(name)) return { kind: "reserved" };
  const lower = name.toLowerCase();
  const of = taken.find((n) => n.toLowerCase() === lower);
  return of === undefined ? undefined : { kind: "duplicate", of };
}

/** Why `name` cannot be a tier name (the judge answers with it), or undefined when it is fine. */
export function tierNameError(name: string, names: readonly string[], selfIndex?: number): string | undefined {
  const problem = tierNameProblem(
    name,
    names.filter((_, i) => i !== selfIndex),
  );
  switch (problem?.kind) {
    case undefined:
      return undefined;
    case "invalid":
      return "start with a letter; then letters, digits, - or _ (max 24)";
    case "reserved":
      return `"${name}" is a reserved name`;
    case "duplicate":
      return `"${problem.of}" already exists`;
  }
}

/** Levenshtein distance, for "did you mean" suggestions. */
function editDistance(a: string, b: string): number {
  const cols = b.split("").map((ch, j) => ({ ch, d: j + 1 }));
  for (const [i, ca] of a.split("").entries()) {
    let diag = i;
    let left = i + 1;
    for (const col of cols) {
      const up = col.d;
      left = Math.min(up + 1, left + 1, diag + (ca === col.ch ? 0 : 1));
      col.d = left;
      diag = up;
    }
  }
  return cols.at(-1)?.d ?? a.length;
}

/** The known key closest to `key` (case-insensitive), when it is plausibly a typo of it. */
export function suggestKey(key: string, known: readonly string[]): string | undefined {
  const k = key.toLowerCase();
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const cand of known) {
    const d = editDistance(k, cand.toLowerCase());
    if (d < bestDist) {
      best = cand;
      bestDist = d;
    }
  }
  return best !== undefined && bestDist <= Math.max(2, Math.floor(best.length / 3)) ? best : undefined;
}

/**
 * Warn about settings that are not part of the config (usually typos, which would otherwise silently
 * keep their default), with a "did you mean" hint. `schema` is the defaults; an empty default object
 * (`routeSubagents.byRole`) is a free-form map; list items follow the shape of the default's first item.
 */
export function unknownKeyWarnings(raw: unknown, schema: unknown = DEFAULT_CONFIG, where = ""): ConfigWarning[] {
  if (Array.isArray(raw) && Array.isArray(schema)) {
    const shape: unknown = schema[0];
    return isRecord(shape) ? raw.flatMap((item, i) => unknownKeyWarnings(item, shape, `${where}[${i}]`)) : [];
  }
  if (!isRecord(raw) || !isRecord(schema)) return [];
  const known = Object.keys(schema);
  if (!known.length) return [];
  const out: ConfigWarning[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const at = where ? `${where}.${key}` : key;
    if (!Object.hasOwn(schema, key)) {
      const hint = suggestKey(key, known);
      out.push(adjusted(at, `unknown setting, ignored${hint ? ` (did you mean "${hint}"?)` : ""}`));
    } else {
      out.push(...unknownKeyWarnings(value, schema[key], at));
    }
  }
  return out;
}
