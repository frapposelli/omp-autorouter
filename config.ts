// Configuration: defaults, file loading (JSON), deep merge, validation, dotted-path edits.
// Pure module (node:fs / node:path / node:os only).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "./textutil.ts";
import type { ThinkingLevel } from "./types.ts";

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
      byRole: Record<string, string>;
      byAgentName: Record<string, string>;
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
  logging: { decisions: boolean; promptExcerpts: boolean; excerptChars: number; /** The decision log moves to decisions.jsonl.1 once it passes this size (one older file is kept). */ maxBytes: number };
  backtest: { maxLive: number; concurrency: number };
}

/** Bump when the classifier rubric/question shape changes; part of cache keys + decision logs. */
export const RUBRIC_VERSION = 1;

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
      select: { include: [], exclude: [], minContext: 0, maxCost: 0, requireReasoning: false, prefer: "position" },
      thinking: "off",
      criteria:
        "Mechanical, low-risk work with an obvious path: typo/format/rename edits, single-file lookups, " +
        "explaining a small snippet, running a known command, trivial config tweaks, short factual questions.",
    },
    {
      name: "standard",
      model: ["auto"],
      select: { include: [], exclude: [], minContext: 0, maxCost: 0, requireReasoning: false, prefer: "position" },
      thinking: "low",
      criteria:
        "Bounded engineering work with a clear goal: implementing a scoped feature, writing or fixing tests, " +
        "code review, refactors across a few files, bugs with a known or easily located cause, routine debugging.",
    },
    {
      name: "complex",
      model: ["auto"],
      select: { include: [], exclude: [], minContext: 0, maxCost: 0, requireReasoning: true, prefer: "position" },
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
    routeSubagents: { enabled: false, byRole: {}, byAgentName: {}, classify: false },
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
  verify: { enabled: false, commands: [], timeoutMs: 600_000, maxAttempts: 3, escalateAfter: 2, onlyAfterEdits: true, outputChars: 4000 },
  circuitBreaker: { enabled: true, failureThreshold: 3, cooldownMs: 120_000 },
  logging: { decisions: true, promptExcerpts: false, excerptChars: 400, maxBytes: 20_000_000 },
  backtest: { maxLive: 200, concurrency: 2 },
};

const THINKING: Record<string, true> = {
  default: true,
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  auto: true,
};

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMP_AUTOROUTER_CONFIG) return env.OMP_AUTOROUTER_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "omp-autorouter", "config.json");
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMP_AUTOROUTER_STATE) return env.OMP_AUTOROUTER_STATE;
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "omp-autorouter");
}

/** Objects merge recursively; arrays and scalars from `over` replace `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isRecord(base) || !isRecord(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

function clampNum(
  warnings: string[],
  where: string,
  v: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    warnings.push(`${where}: expected number, using ${fallback}`);
    return fallback;
  }
  if (v < min || v > max) {
    const c = Math.min(max, Math.max(min, v));
    warnings.push(`${where}: ${v} out of range [${min}, ${max}], clamped to ${c}`);
    return c;
  }
  return v;
}

function stringList(warnings: string[], where: string, v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    warnings.push(`${where}: expected an array of strings, ignored`);
    return [];
  }
  return v;
}

/** Longest criteria text kept: it is sent to the judge with every classification. */
export const MAX_CRITERIA_CHARS = 2000;

/** `(a+)+`, `(.*)*`, `(x|y+){2,}`: a group that contains a repetition and is itself repeated. */
const NESTED_REPEAT = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*]|\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\{\d+,\d*\}/;

function boundedCriteria(warnings: string[], index: number, raw: unknown, name: string): string {
  const text = typeof raw === "string" && raw.trim() ? raw.trim() : `Tier ${name}.`;
  if (text.length <= MAX_CRITERIA_CHARS) return text;
  warnings.push(`tiers[${index}] (${name}): criteria is ${text.length} characters, cut to ${MAX_CRITERIA_CHARS}`);
  return text.slice(0, MAX_CRITERIA_CHARS);
}

function validateSelect(warnings: string[], where: string, v: unknown): TierSelect {
  const s = isRecord(v) ? v : {};
  if (v !== undefined && !isRecord(v)) warnings.push(`${where}: expected an object, ignored`);
  const prefer = s.prefer === undefined ? "position" : s.prefer;
  if (prefer !== "position" && prefer !== "cheapest" && prefer !== "best")
    warnings.push(`${where}.prefer: unknown "${String(prefer)}", using "position"`);
  return {
    include: stringList(warnings, `${where}.include`, s.include),
    exclude: stringList(warnings, `${where}.exclude`, s.exclude),
    minContext: s.minContext === undefined ? 0 : clampNum(warnings, `${where}.minContext`, s.minContext, 0, 100_000_000, 0),
    maxCost: s.maxCost === undefined ? 0 : clampNum(warnings, `${where}.maxCost`, s.maxCost, 0, 1_000_000, 0),
    requireReasoning: s.requireReasoning === true,
    prefer: prefer === "cheapest" || prefer === "best" ? prefer : "position",
  };
}

/** Validate+normalize a merged config. Never throws; invalid parts revert to defaults with warnings. */
/**
 * A section that must be an object but is not (`"routing": null`, `"evaluator": 5`) goes back to its
 * defaults with a warning, so the checks below can read every setting.
 */
function repairSections(target: Record<string, unknown>, schema: Record<string, unknown>, where: string, warnings: string[]): void {
  for (const [key, def] of Object.entries(schema)) {
    if (!isRecord(def)) continue;
    const at = where ? `${where}.${key}` : key;
    const value = target[key];
    if (!isRecord(value)) {
      if (value !== undefined) warnings.push(`${at}: expected an object, using defaults`);
      target[key] = structuredClone(def);
    } else repairSections(value, def, at, warnings);
  }
}

export function validateConfig(raw: AutorouterConfig): { config: AutorouterConfig; warnings: string[] } {
  const w: string[] = unknownKeyWarnings(raw);
  const d = DEFAULT_CONFIG;
  const c = structuredClone(raw);
  repairSections(c, d, "", w);

  c.enabled = c.enabled !== false;
  c.evaluator.historyMessages = Math.floor(
    clampNum(w, "evaluator.historyMessages", c.evaluator.historyMessages, 0, 8, d.evaluator.historyMessages),
  );
  const om = c.evaluator.omp;
  const rawSel: unknown = om.model;
  om.model = (Array.isArray(rawSel) ? rawSel : [rawSel]).filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim());
  if (!om.model.length) {
    w.push('evaluator.omp.model: empty, using ["@judge"]');
    om.model = ["@judge"];
  }
  // 0 would mean "no deadline": a hung gateway would then hold every prompt up to the host's handler budget.
  om.timeoutMs = clampNum(w, "evaluator.omp.timeoutMs", om.timeoutMs, 250, 25_000, d.evaluator.omp.timeoutMs);
  om.stateChars = Math.floor(clampNum(w, "evaluator.omp.stateChars", om.stateChars, 500, 200_000, d.evaluator.omp.stateChars));
  c.evaluator.cache.ttlMs = clampNum(w, "evaluator.cache.ttlMs", c.evaluator.cache.ttlMs, 0, 86_400_000, 300_000);
  c.evaluator.cache.maxEntries = Math.floor(
    clampNum(w, "evaluator.cache.maxEntries", c.evaluator.cache.maxEntries, 0, 100_000, 256),
  );

  // Tiers: need >=2 well-formed, uniquely named entries, else defaults.
  const seen = new Set<string>();
  const tiers: TierConfig[] = [];
  if (Array.isArray(c.tiers)) {
    for (const [i, t] of c.tiers.entries()) {
      if (!isRecord(t) || typeof t.name !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/i.test(t.name)) {
        w.push(`tiers[${i}]: missing/invalid name, skipped`);
        continue;
      }
      if (isReservedName(t.name)) {
        w.push(`tiers[${i}]: "${t.name}" is a reserved name, skipped`);
        continue;
      }
      if (seen.has(t.name)) {
        w.push(`tiers[${i}]: duplicate name "${t.name}", skipped`);
        continue;
      }
      const rawModel: unknown = t.model;
      const candidates = (Array.isArray(rawModel) ? rawModel : [rawModel])
        .filter((m): m is string => typeof m === "string" && m.trim() !== "")
        .map((m) => m.trim());
      if (!candidates.length) {
        w.push(`tiers[${i}] (${t.name}): missing model (use "auto", a spec, or a list), skipped`);
        continue;
      }
      const thinking = typeof t.thinking === "string" && Object.hasOwn(THINKING, t.thinking) ? t.thinking : "default";
      if (t.thinking !== undefined && thinking !== t.thinking)
        w.push(`tiers[${i}] (${t.name}): unknown thinking "${String(t.thinking)}", using "default"`);
      seen.add(t.name);
      tiers.push({
        name: t.name,
        model: candidates,
        select: validateSelect(w, `tiers[${i}].select`, t.select),
        thinking: thinking as ThinkingLevel,
        criteria: boundedCriteria(w, i, t.criteria, t.name),
      });
    }
  }
  if (tiers.length < 2) {
    w.push("tiers: need at least 2 valid tiers, using defaults");
    c.tiers = structuredClone(d.tiers);
  } else {
    c.tiers = tiers;
  }

  const mp = c.models;
  mp.include = stringList(w, "models.include", mp.include);
  mp.exclude = stringList(w, "models.exclude", mp.exclude);
  mp.maxCost = clampNum(w, "models.maxCost", mp.maxCost, 0, 1_000_000, 0);
  mp.latestOnly = mp.latestOnly !== false;
  mp.clampThinking = mp.clampThinking !== false;
  const r = c.routing;
  r.minConfidence = clampNum(w, "routing.minConfidence", r.minConfidence, 0, 1, d.routing.minConfidence);
  if (!["keep", "default", "escalate"].includes(r.onUncertain)) {
    w.push(`routing.onUncertain: unknown "${r.onUncertain}", using "default"`);
    r.onUncertain = "default";
  }
  if (!["keep", "default"].includes(r.onUnavailable)) {
    w.push(`routing.onUnavailable: unknown "${r.onUnavailable}", using "keep"`);
    r.onUnavailable = "keep";
  }
  if (!c.tiers.some((t) => t.name === r.defaultTier)) {
    const fb = c.tiers[Math.floor((c.tiers.length - 1) / 2)].name;
    w.push(`routing.defaultTier: "${r.defaultTier}" is not a tier, using "${fb}"`);
    r.defaultTier = fb;
  }
  r.dedupeMs = clampNum(w, "routing.dedupeMs", r.dedupeMs, 0, 600_000, d.routing.dedupeMs);
  r.minPromptChars = Math.floor(clampNum(w, "routing.minPromptChars", r.minPromptChars, 0, 100_000, 1));
  r.routeWhileStreaming = r.routeWhileStreaming === true;
  r.notify = r.notify === true;
  r.dryRun = r.dryRun === true;
  r.skipPatterns = (Array.isArray(r.skipPatterns) ? r.skipPatterns : []).filter((p, i) => {
    try {
      new RegExp(String(p));
      if (NESTED_REPEAT.test(String(p))) {
        w.push(`routing.skipPatterns[${i}]: "${String(p)}" repeats a repeated group (can take exponential time), dropped`);
        return false;
      }
      return true;
    } catch {
      w.push(`routing.skipPatterns[${i}]: invalid regex, dropped`);
      return false;
    }
  });
  const rs = r.routeSubagents;
  rs.enabled = rs.enabled === true;
  if (!isRecord(rs.byRole)) rs.byRole = {};
  if (!isRecord(rs.byAgentName)) rs.byAgentName = {};
  rs.classify = rs.classify === true;

  const l = c.learning;
  l.enabled = l.enabled !== false;
  l.lr = clampNum(w, "learning.lr", l.lr, 0, 1, d.learning.lr);
  l.gateLr = clampNum(w, "learning.gateLr", l.gateLr, 0, 1, d.learning.gateLr);
  l.maxBias = clampNum(w, "learning.maxBias", l.maxBias, 0, 10, d.learning.maxBias);
  l.maxGate = clampNum(w, "learning.maxGate", l.maxGate, 0, 1, d.learning.maxGate);
  l.minSamples = Math.floor(clampNum(w, "learning.minSamples", l.minSamples, 0, 10_000, d.learning.minSamples));
  l.overrideNegativeWeight = clampNum(w, "learning.overrideNegativeWeight", l.overrideNegativeWeight, 0, 1, 0.5);
  l.retryNegativeWeight = clampNum(w, "learning.retryNegativeWeight", l.retryNegativeWeight, 0, 1, 0.2);
  l.autoPositiveWeight = clampNum(w, "learning.autoPositiveWeight", l.autoPositiveWeight, 0, 1, 0.1);
  l.judgeScoring = l.judgeScoring === true;
  l.judgeWeight = clampNum(w, "learning.judgeWeight", l.judgeWeight, 0, 1, 0.5);
  l.judgeAnswerChars = Math.floor(clampNum(w, "learning.judgeAnswerChars", l.judgeAnswerChars, 200, 20_000, 3000));
  l.exploreRate = clampNum(w, "learning.exploreRate", l.exploreRate, 0, 0.5, 0);
  l.verifyWeight = clampNum(w, "learning.verifyWeight", l.verifyWeight, 0, 1, 0.5);

  const v = c.verify;
  v.enabled = v.enabled === true;
  v.commands = stringList(w, "verify.commands", v.commands).map((x) => x.trim()).filter(Boolean);
  if (v.enabled && !v.commands.length) w.push("verify.enabled: no verify.commands configured, nothing will run");
  v.timeoutMs = clampNum(w, "verify.timeoutMs", v.timeoutMs, 1000, 3_600_000, 600_000);
  v.maxAttempts = Math.floor(clampNum(w, "verify.maxAttempts", v.maxAttempts, 1, 20, 3));
  v.escalateAfter = Math.floor(clampNum(w, "verify.escalateAfter", v.escalateAfter, 0, 20, 2));
  v.onlyAfterEdits = v.onlyAfterEdits !== false;
  v.outputChars = Math.floor(clampNum(w, "verify.outputChars", v.outputChars, 200, 100_000, 4000));

  const cb = c.circuitBreaker;
  cb.enabled = cb.enabled !== false;
  cb.failureThreshold = Math.floor(clampNum(w, "circuitBreaker.failureThreshold", cb.failureThreshold, 1, 100, 3));
  cb.cooldownMs = clampNum(w, "circuitBreaker.cooldownMs", cb.cooldownMs, 1000, 86_400_000, 120_000);

  c.logging.decisions = c.logging.decisions !== false;
  c.logging.promptExcerpts = c.logging.promptExcerpts === true;
  c.logging.excerptChars = Math.floor(clampNum(w, "logging.excerptChars", c.logging.excerptChars, 40, 20_000, 400));
  c.logging.maxBytes = Math.floor(clampNum(w, "logging.maxBytes", c.logging.maxBytes, 100_000, 2_000_000_000, 20_000_000));
  c.backtest.maxLive = Math.floor(clampNum(w, "backtest.maxLive", c.backtest.maxLive, 1, 10_000, 200));
  c.backtest.concurrency = Math.floor(clampNum(w, "backtest.concurrency", c.backtest.concurrency, 1, 16, 2));

  return { config: c, warnings: w };
}

/** Raw user overrides on disk ({} if missing). Throws on unparsable JSON. */
export function readUserConfig(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${file}: top level must be a JSON object`);
  return parsed;
}

export function writeUserConfig(file: string, data: Record<string, unknown>): void {
  // A config that is a symlink (dotfile managers) is updated in place: renaming over the link would replace it.
  let target = file;
  let mode = 0o600;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // New file.
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, target);
}

export function loadConfig(file: string = configPath()): {
  config: AutorouterConfig;
  warnings: string[];
  file: string;
} {
  let user: Record<string, unknown> = {};
  const pre: string[] = [];
  try {
    user = readUserConfig(file);
  } catch (err) {
    pre.push(`config ${file}: ${(err as Error).message}; using defaults`);
  }
  let config: AutorouterConfig;
  let warnings: string[];
  try {
    ({ config, warnings } = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user)));
  } catch (err) {
    // Loading must never throw: an extension that cannot load its config cannot offer /router to fix it.
    pre.push(`config ${file}: ${(err as Error).message}; using defaults`);
    ({ config, warnings } = validateConfig(structuredClone(DEFAULT_CONFIG)));
  }
  if (process.env.OMP_AUTOROUTER_DISABLED && process.env.OMP_AUTOROUTER_DISABLED !== "0") config.enabled = false;
  return { config, warnings: [...pre, ...warnings], file };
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
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = splitPath(dotted);
  let cur: Record<string, unknown> = obj;
  for (const [i, p] of parts.slice(0, -1).entries()) {
    const next = cur[p];
    // A missing container is an array when the segment after it is an index (tiers.0.name), else an object.
    if (next === null || typeof next !== "object") cur[p] = /^\d+$/.test(parts[i + 1]) ? [] : {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function unsetPath(obj: Record<string, unknown>, dotted: string): boolean {
  const parts = splitPath(dotted);
  let cur: unknown = obj;
  for (const p of parts.slice(0, -1)) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, p)) return false;
    cur = (cur as Record<string, unknown>)[p];
  }
  if (cur === null || typeof cur !== "object") return false;
  const last = parts[parts.length - 1];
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

const TIER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;

/** Why `name` cannot be a tier name (the judge answers with it), or undefined when it is fine. */
export function tierNameError(name: string, names: readonly string[], selfIndex?: number): string | undefined {
  if (!TIER_NAME.test(name)) return "start with a letter; then letters, digits, - or _ (max 24)";
  if (isReservedName(name)) return `"${name}" is a reserved name`;
  const clash = names.findIndex((n, i) => i !== selfIndex && n.toLowerCase() === name.toLowerCase());
  return clash >= 0 ? `"${names[clash]}" already exists` : undefined;
}

/** Levenshtein distance, for "did you mean" suggestions. */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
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
export function unknownKeyWarnings(raw: unknown, schema: unknown = DEFAULT_CONFIG, where = ""): string[] {
  if (Array.isArray(raw) && Array.isArray(schema)) {
    const shape: unknown = schema[0];
    return isRecord(shape) ? raw.flatMap((item, i) => unknownKeyWarnings(item, shape, `${where}[${i}]`)) : [];
  }
  if (!isRecord(raw) || !isRecord(schema)) return [];
  const known = Object.keys(schema);
  if (!known.length) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const at = where ? `${where}.${key}` : key;
    if (!Object.hasOwn(schema, key)) {
      const hint = suggestKey(key, known);
      out.push(`${at}: unknown setting, ignored${hint ? ` (did you mean "${hint}"?)` : ""}`);
    } else {
      out.push(...unknownKeyWarnings(value, schema[key], at));
    }
  }
  return out;
}
