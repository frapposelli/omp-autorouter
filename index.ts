// omp-autorouter: classify each user prompt with an omp judge model (System One)
// and switch the session model + thinking level to the configured tier. Learns per-tier bias and
// confidence gates from feedback, and backtests routing against logged decisions or a corpus.

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { GatewayTransport } from "./gateway.ts";
import { StdioGateway, defaultGatewayCommand } from "./gateway.ts";
import type { CorpusReport, LiveReport } from "./backtest.ts";
import { corpusBacktest, liveBacktest, offlineBacktest, renderLive, renderOffline } from "./backtest.ts";
import type { AutorouterConfig, TierConfig } from "./config.ts";
import {
  DEFAULT_CONFIG,
  RUBRIC_VERSION,
  configPath,
  deepMerge,
  getPath,
  loadConfig,
  parseCliValue,
  readUserConfig,
  setPath,
  stateDir,
  tierNameError,
  unsetPath,
  validateConfig,
  writeUserConfig,
} from "./config.ts";
import { CircuitBreaker } from "./breaker.ts";
import { ClassifierError, SystemOneClient } from "./evaluator.ts";
import type { LearningState, TierStats } from "./learning.ts";
import { applyReward, emptyLearning, parseLearning, replayOutcomes, tierParams } from "./learning.ts";
import type { CatalogModel, SwitchNeeds } from "./models.ts";
import { buildPool, effectiveThinking, modelKey, price, resolveTier } from "./models.ts";
import { select } from "./policy.ts";
import type { BranchEntryLike } from "./state.ts";
import { buildState, contentText } from "./state.ts";
import type { ChipState, ChipTheme, PresetLayout } from "./statusbar.ts";
import { renderChip, wovenLayout } from "./statusbar.ts";
import type { Row } from "./report.ts";
import { BLANK, jsonRows, kv, outcome, plainRows, renderRows, seg, storedRows } from "./report.ts";
import type { ExplainView, LogEntry, TierView } from "./reports.ts";
import { backtestRows, breakerRows, configChangeRows, dryRunRows, explainRows, feedbackRows, helpRows, judgesRows, learnRows, logRows, modelsRows, reloadRows, testRows } from "./reports.ts";
import type { StatusView } from "./statusview.ts";
import { statusRows } from "./statusview.ts";
import type { ConfigUiHost, GuardedView, UiChange } from "./configui.ts";
import { ConfigUi, guardView } from "./configui.ts";
import { CORPUS_FILE, DECISIONS_FILE, LEARNING_FILE, Store } from "./store.ts";
import { excerpt, hash64, isRecord, normalizeForHash, redact } from "./textutil.ts";
import type { Classification, CorpusItem, DecisionRecord, OutcomeRecord, SystemOneState } from "./types.ts";

const STATUS_KEY = "autorouter";
const ENTRY_TYPE = "omp-autorouter.decision";
const REPORT_TYPE = "omp-autorouter.report";

interface Pending {
  decisionId: string;
  tier: string;
  /** provider/id the router switched to (or kept) for this decision. */
  modelKey: string;
  penalized: boolean;
  settled: boolean;
  fallbackApplied: boolean;
  /** A retry or fallback already counted against this model's circuit. */
  failed: boolean;
  /** Redacted, bounded prompt kept in memory only for judge scoring. */
  prompt?: string;
}

/** What configview.tsx provides: the editor mounted as a node that also receives mouse reports and pastes. */
interface ViewModule {
  configNode(make: (requestRender: () => void) => GuardedView): unknown;
}

/** One undoable editor change: the config file before it, and the learned stats it moved or dropped. */
interface HistoryEntry {
  label: string;
  user: Record<string, unknown>;
  learn?: { kind: "rename"; from: string; to: string } | { kind: "delete"; name: string; stats: TierStats };
}

/** Carry a tier's learned stats to another name (a rename, or its undo). */
function moveStats(s: LearningState, from: string, to: string): void {
  if (from === to || !Object.hasOwn(s.tiers, from)) return;
  s.tiers[to] = s.tiers[from];
  delete s.tiers[from];
}

const SKIP_TTL_MS = 10 * 60_000;
/** First line of the continuation `verify` hands the agent; a prompt carrying it is never routed. */
export const VERIFY_MARKER = "[autorouter verify]";
/** Tools whose successful result means the run changed files (`verify.onlyAfterEdits`). */
const EDIT_TOOLS: Record<string, true> = { edit: true, write: true, ast_edit: true, resolve: true, task: true };
/** Task assignments remembered between the `task` tool call and its subagents' spawns. */
const MAX_TASK_TEXTS = 64;

/** Verification state for the latest routed prompt of the session. */
interface VerifyRun {
  /** Decision the next verification result is credited to (moves to the escalated decision). */
  decisionId: string | undefined;
  tier: string | null;
  /** Verification passes run for this prompt. */
  attempts: number;
  /** Failures since the last escalation. */
  failures: number;
  /** Files changed since the last pass. */
  dirty: boolean;
}

type CheckResult = { ok: true } | { ok: false; command: string; code: number; killed: boolean; output: string; aborted?: boolean };

/** Subagent spawn as omp 19.4 sends it (`agent` is the agent name); the object form is accepted too. */
export interface SubagentSpawnLike {
  agent?: string | { name?: string };
  modelRole?: string;
  parentToolCallId?: string;
  itemIndex?: number;
}
const SKIP_MATCH_CHARS = 4000;
const FATAL_CONFIG_WARNING = /need at least 2 valid tiers|expected an object, using defaults|reserved name, skipped|duplicate name/;

/** Non-empty trimmed lowercase lines: what a submission looks like once it is queued and joined with others. */
function textLines(text: string): string[] {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim().toLowerCase())
    .filter(Boolean);
}

/** `needle` occurs in `hay` as consecutive whole entries. */
function containsRun(hay: readonly string[], needle: readonly string[]): boolean {
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((n, k) => hay[i + k] === n)) return true;
  return false;
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class Autorouter {
  cfg: AutorouterConfig = DEFAULT_CONFIG;
  warnings: string[] = [];
  readonly store: Store;
  learning: LearningState = emptyLearning();
  readonly client: SystemOneClient;
  private readonly gateway: GatewayTransport;
  /** Session-scoped kill switch toggled by /router on|off (config.enabled is the persistent one). */
  sessionEnabled = true;
  /** Session override of routing.dryRun (/router dryrun on|off); undefined follows the config. */
  sessionDry: boolean | undefined;
  readonly breaker = new CircuitBreaker(() => this.cfg.circuitBreaker);
  private readonly recent = new Map<string, number>();
  private readonly warnedOnce = new Set<string>();
  private pending: Pending | undefined;
  private lastDecision: DecisionRecord | undefined;
  private lastClassifierError: string | undefined;
  private sessionId = "";
  /** Bumped when the session changes; a classification that finishes in another epoch is dropped. */
  private epoch = 0;
  /** Submissions `input` skipped, as lines; consumed by the matching before_agent_start. */
  private skipped: Array<{ lines: string[]; at: number }> = [];
  /** In-flight judge scoring jobs; drained (briefly) at shutdown so short-lived `omp -p` runs still record them. */
  private readonly scoring = new Set<Promise<void>>();
  /** `task` tool assignments by `<toolCallId>:<item index>`, consumed when that subagent spawns. */
  private readonly taskTexts = new Map<string, string>();
  private verifyRun: VerifyRun | undefined;

  constructor(
    private readonly pi: ExtensionAPI,
    opts: { gateway?: GatewayTransport } = {},
  ) {
    this.store = new Store(stateDir());
    this.gateway = opts.gateway ?? new StdioGateway(defaultGatewayCommand());
    this.client = new SystemOneClient({ gateway: this.gateway });
    this.reload();
  }

  /**
   * Start omp's judge gateway ahead of the first prompt, but only once a judge has answered in this
   * process (e.g. after /new): judge-less setups never pay its ~300 MB just for a 401.
   */
  warmEvaluator(): void {
    if (this.active && this.client.ompAnswered && this.gateway instanceof StdioGateway)
      this.gateway.warm();
  }

  async shutdown(): Promise<void> {
    // session_shutdown has a 2 s budget: wait up to 1.5 s for scoring already under way.
    if (this.scoring.size) await Promise.race([Promise.allSettled([...this.scoring]), new Promise((r) => setTimeout(r, 1500))]);
    this.gateway.close();
  }

  reload(): void {
    const { config, warnings } = loadConfig(configPath());
    this.cfg = config;
    this.warnings = warnings;
    try {
      this.learning = parseLearning(this.store.readJson(LEARNING_FILE));
    } catch (err) {
      this.warnings.push(`learning state unreadable (${(err as Error).message}); starting fresh`);
      this.learning = emptyLearning();
    }
    this.client.clearCache();
  }

  /** Dry run: classify and log, never switch. */
  get dry(): boolean {
    return this.sessionDry ?? this.cfg.routing.dryRun;
  }

  get active(): boolean {
    return this.cfg.enabled && this.sessionEnabled;
  }

  private warnOnce(ctx: ExtensionContext | undefined, key: string, msg: string): void {
    if (this.warnedOnce.has(key)) return;
    this.warnedOnce.add(key);
    this.pi.logger?.warn?.(`autorouter: ${msg}`);
    if (ctx?.hasUI) ctx.ui.notify(`autorouter: ${msg}`, "warning");
  }

  private tier(name: string | null): TierConfig | undefined {
    return name ? this.cfg.tiers.find((t) => t.name === name) : undefined;
  }

  // ── routing ──────────────────────────────────────────────────────────────

  private skipCache: { source: readonly string[]; compiled: RegExp[] } | undefined;

  private skipRegexes(): RegExp[] {
    const source = this.cfg.routing.skipPatterns;
    if (this.skipCache?.source !== source) this.skipCache = { source, compiled: source.map((p) => new RegExp(p)) };
    return this.skipCache.compiled;
  }

  /** Reasons a prompt is never classified. Returns undefined when routable. */
  skipReason(text: string): string | undefined {
    const t = text.trim();
    if (!t) return "empty";
    if (t.startsWith("/")) return "command";
    if (t.startsWith("!") || t.startsWith("$")) return "shell";
    if (t.length < this.cfg.routing.minPromptChars) return "short";
    // Patterns are compiled once per config and run on the start of the prompt only: a user regex
    // runs synchronously on the input path, so what it can be fed is bounded.
    const head = t.length > SKIP_MATCH_CHARS ? t.slice(0, SKIP_MATCH_CHARS) : t;
    for (const re of this.skipRegexes()) if (re.test(head)) return "skipPattern";
    return undefined;
  }

  /**
   * True if this prompt was already seen within dedupeMs. `input` and `before_agent_start` both
   * fire for one submission, and `before_agent_start` can re-enter for the same batch.
   */
  private seen(text: string, now: number): boolean {
    for (const [k, ts] of this.recent) if (now - ts > this.cfg.routing.dedupeMs) this.recent.delete(k);
    const k = hash64(normalizeForHash(text));
    if (this.recent.has(k)) return true;
    this.recent.set(k, now);
    return false;
  }

  /**
   * Record a submission `input` deliberately did not route (a steer/follow-up while streaming), so the
   * `before_agent_start` that fires when its batch is dequeued (possibly much later, possibly joined
   * with other queued messages) does not route it mid-run either. Kept as whole lines, so a short steer
   * ("ok") cannot suppress a later prompt that merely contains it; entries expire after ten minutes.
   */
  markSkipped(text: string, now = Date.now()): void {
    const lines = textLines(text);
    if (!lines.length) return;
    this.skipped.push({ lines, at: now });
    if (this.skipped.length > 64) this.skipped.shift();
  }

  /** True (and consumed) when a dequeued batch contains, as whole consecutive lines, a submission `input` skipped. */
  private consumeSkipped(text: string, now = Date.now()): boolean {
    this.skipped = this.skipped.filter((s) => now - s.at < SKIP_TTL_MS);
    if (!this.skipped.length) return false;
    const batch = textLines(text);
    let hit = false;
    this.skipped = this.skipped.filter((s) => {
      const found = containsRun(batch, s.lines);
      hit ||= found;
      return !found;
    });
    return hit;
  }

  /** Per-session state lives on one instance: drop it when the session changes (/new, resume, switch). */
  syncSession(ctx: ExtensionContext): void {
    const sid = safeSessionId(ctx);
    if (sid === this.sessionId) return;
    this.sessionId = sid;
    // Anything still in flight for the old session must not act on this one (see `route`).
    this.epoch++;
    this.pending = undefined;
    this.lastDecision = undefined;
    this.recent.clear();
    this.skipped = [];
    this.taskTexts.clear();
    this.verifyRun = undefined;
    // `/router off` and `/router dryrun` are per session: a new session starts from the configuration.
    this.sessionEnabled = true;
    this.sessionDry = undefined;
  }

  async route(text: string, ctx: ExtensionContext, trigger: string, images = false): Promise<DecisionRecord | undefined> {
    if (!this.active) return undefined;
    if (ctx.agent && ctx.agent.kind !== "main") return undefined;
    this.syncSession(ctx);
    const epoch = this.epoch;
    if (this.skipReason(text)) return undefined;
    // A verification continuation is part of the run it checks, not a new prompt.
    if (text.includes(VERIFY_MARKER)) return undefined;
    if (this.consumeSkipped(text)) return undefined;
    const now = Date.now();
    if (this.seen(text, now)) return undefined;

    this.detectOverride(ctx);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, renderChip({ kind: "classifying" }, ctx.ui.theme));
    // Prompt estimate (~4 chars/token) on top of what the session already holds.
    const contextTokens = Math.ceil(text.length / 4) + (ctx.getContextUsage()?.tokens ?? 0);
    const needs: SwitchNeeds = { contextTokens, images, currentKey: modelKey(ctx.models.current()) || undefined };
    const blocked = this.breaker.blocked();
    const dry = this.dry;

    const stateChars = this.stateChars();
    let branch: unknown[] = [];
    try {
      branch = ctx.sessionManager.getBranch() as unknown[];
    } catch {
      branch = [];
    }
    const state = buildState({
      prompt: text,
      branch: branch as BranchEntryLike[],
      historyMessages: this.cfg.evaluator.historyMessages,
      stateChars,
    });

    const params = tierParams(this.learning, this.cfg);
    let classification: Classification | undefined;
    let reason: string;
    let selected: string | null = null;
    const started = Date.now();
    try {
      classification = await this.client.classify(state, this.cfg);
      this.lastClassifierError = undefined;
      const sel = select(classification, this.cfg, params);
      selected = sel.tier;
      reason = sel.reason;
    } catch (err) {
      const msg = err instanceof ClassifierError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
      this.lastClassifierError = msg;
      this.warnOnce(ctx, `classifier:${err instanceof ClassifierError ? err.code : "other"}`, `classifier unavailable (${msg})`);
      reason = `unavailable:${err instanceof ClassifierError ? err.code : "error"}`;
      if (this.cfg.routing.onUnavailable === "default") selected = this.cfg.routing.defaultTier;
    }

    // The session changed while the judge was thinking (/new, resume): this answer belongs to a session
    // that is gone, and applying it would switch the new session's model and plant a stale decision.
    if (this.epoch !== epoch || safeSessionId(ctx) !== this.sessionId) return undefined;

    const tier = this.tier(selected);
    let action: "switch" | "keep" = "keep";
    let target: CatalogModel | undefined;
    let via: string | null = null;
    let tried: string[] | undefined;
    let thinking: string | undefined;
    let wouldSwitch: boolean | undefined;
    if (tier) {
      const res = resolveTier(tier, this.cfg.tiers.indexOf(tier), this.cfg, ctx.models, undefined, needs, blocked);
      target = res.model;
      via = res.via;
      tried = res.tried;
      if (target) thinking = this.cfg.models.clampThinking ? effectiveThinking(tier.thinking, target) : tier.thinking;
      if (!target) {
        const tried = res.tried.join(", ");
        this.warnOnce(ctx, `unresolved:${tier.name}:${tried}`, `tier "${tier.name}" [${tried}] has no available model that fits this turn; keeping current model`);
        reason = `unresolved:${tried}`;
      } else if (dry) {
        // Everything but the switch: what would change, recorded and shown, never applied.
        wouldSwitch = modelKey(ctx.models.current()) !== modelKey(target) || (thinking !== undefined && thinking !== "default" && this.pi.getThinkingLevel() !== thinking);
      } else {
        try {
          const switched = await this.apply(target, tier, ctx);
          action = switched ? "switch" : "keep";
          if (!switched && modelKey(ctx.models.current()) !== modelKey(target)) {
            reason = "setModel_refused";
            this.noteFailure(ctx, modelKey(target), "switch refused");
          }
        } catch (err) {
          reason = `setModel_failed:${(err as Error)?.message ?? err}`;
          this.noteFailure(ctx, modelKey(target), `switch failed: ${(err as Error)?.message ?? err}`);
          this.warnOnce(ctx, `setModel:${modelKey(target)}`, `could not switch to ${modelKey(target)}: ${(err as Error)?.message}`);
        }
      }
    }

    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: newId(),
      ts: now,
      sessionId: safeSessionId(ctx),
      trigger,
      promptHash: this.store.keyedHash(normalizeForHash(text)),
      excerpt: this.cfg.logging.promptExcerpts ? excerpt(redact(text), this.cfg.logging.excerptChars) : undefined,
      evaluator: classification ? classification.source : "none",
      evaluatorModel: classification?.model ?? null,
      classified: classification?.choice ?? null,
      confidence: classification?.confidence ?? null,
      probabilities: classification?.probabilities ?? null,
      bias: params.bias,
      gates: params.gates,
      selectedTier: selected,
      action,
      reason,
      targetSpec: via,
      targetModelId: target ? modelKey(target) : null,
      tried,
      thinking,
      dryRun: dry || undefined,
      wouldSwitch,
      circuit: blocked.size ? [...blocked] : undefined,
      latencyMs: Date.now() - started,
      contextTokens,
      rubric: RUBRIC_VERSION,
    };
    this.persist(decision);
    this.lastDecision = decision;
    const current = modelKey(ctx.models.current());
    this.pending =
      !dry && selected && tier && target && current === modelKey(target)
        ? { decisionId: decision.id, tier: selected, modelKey: current, penalized: false, settled: false, fallbackApplied: false, failed: false, prompt: this.cfg.learning.judgeScoring ? excerpt(redact(text), 2000) : undefined }
        : undefined;
    // A new prompt starts a new verification run; in a dry run nothing was routed, so nothing is verified.
    this.verifyRun = dry ? undefined : { decisionId: this.pending?.decisionId, tier: this.pending?.tier ?? null, attempts: 0, failures: 0, dirty: false };
    this.updateStatus(ctx, decision, classification?.cached === true);
    if (this.cfg.routing.notify && ctx.hasUI && action === "switch") ctx.ui.notify(`autorouter: ${describe(decision)}`, "info");
    else if (this.cfg.routing.notify && ctx.hasUI && wouldSwitch) ctx.ui.notify(`autorouter (dry run): would switch → ${decision.targetModelId} ${decision.thinking ?? ""}`.trim(), "info");
    return decision;
  }

  /** Switch model and/or thinking (clamped to what the model supports). Returns true when anything changed. */
  private async apply(target: CatalogModel, tier: TierConfig, ctx: ExtensionContext): Promise<boolean> {
    let changed = false;
    if (modelKey(ctx.models.current()) !== modelKey(target)) {
      const ok = await this.pi.setModel(target);
      if (ok === false) return false;
      changed = true;
    }
    // setModel resets thinking to the model default, so apply the tier level afterwards.
    const thinking = this.cfg.models.clampThinking ? effectiveThinking(tier.thinking, target) : tier.thinking;
    if (thinking !== "default" && this.pi.getThinkingLevel() !== thinking) {
      this.pi.setThinkingLevel(thinking);
      changed = true;
    }
    return changed;
  }

  private persist(d: DecisionRecord): void {
    if (!this.cfg.logging.decisions) return;
    try {
      this.store.appendJsonl(DECISIONS_FILE, d, this.cfg.logging.maxBytes);
    } catch (err) {
      this.warnOnce(undefined, "store", `cannot write ${this.store.file(DECISIONS_FILE)}: ${(err as Error).message}`);
    }
    try {
      const { excerpt: _omit, ...entry } = d;
      this.pi.appendEntry(ENTRY_TYPE, entry);
    } catch {
      // Session persistence is best-effort; the JSONL log is authoritative.
    }
  }

  /** The router's chip, woven into omp's status line (see weaveStatusSegment). */
  updateStatus(ctx: ExtensionContext, d?: DecisionRecord, cached = false): void {
    if (!ctx.hasUI) return;
    // Disabled in config or by OMP_AUTOROUTER_DISABLED: no chip at all; `/router off` shows "router off".
    ctx.ui.setStatus(STATUS_KEY, this.cfg.enabled ? renderChip(this.chipState(d, cached), ctx.ui.theme) : undefined);
  }

  private chipState(d: DecisionRecord | undefined, cached: boolean): ChipState {
    if (!this.active) return { kind: "off" };
    if (!d) return { kind: "idle", evaluator: this.dry ? "router dry run" : "router" };
    const tier = d.selectedTier ?? d.classified;
    if (!tier) return { kind: "unavailable" };
    return {
      kind: "decision",
      tier,
      rank: Math.max(0, this.cfg.tiers.findIndex((t) => t.name === tier)),
      tierCount: this.cfg.tiers.length,
      confidence: d.confidence,
      uncertain: d.reason.startsWith("uncertain"),
      cached,
      dry: d.dryRun === true,
    };
  }

  // ── evaluator ────────────────────────────────────────────────────────────

  private stateChars(): number {
    return this.cfg.evaluator.omp.stateChars;
  }

  breakerView(rest: string[]): Row[] {
    const c = this.cfg.circuitBreaker;
    let message: Row | undefined;
    if (rest[0] === "reset") {
      const n = this.breaker.reset(rest[1]);
      message = n ? outcome("ok", rest[1] ? `circuit for ${rest[1]} closed` : `${n} circuit${n === 1 ? "" : "s"} closed`) : outcome("warn", rest[1] ? `no failures on record for ${rest[1]}` : "nothing to reset");
    } else if (rest[0] !== undefined) return [outcome("warn", "usage: /router breaker [reset [provider/model]]")];
    return breakerRows({ enabled: c.enabled, failureThreshold: c.failureThreshold, cooldownMs: c.cooldownMs, entries: this.breaker.snapshot(), message });
  }

  /** `/router explain [id]`: one logged decision in full. The id may be any unique part of it (see /router log). */
  explainView(query?: string): Row[] {
    const recs = this.store.readJsonl<DecisionRecord | OutcomeRecord>(DECISIONS_FILE);
    const decisions = recs.filter((r): r is DecisionRecord => r.kind === "decision");
    let d: DecisionRecord | undefined;
    if (!query) d = this.lastDecision ?? decisions.at(-1);
    else {
      const hits = decisions.filter((x) => x.id === query || x.id.includes(query));
      const exact = hits.find((x) => x.id === query);
      if (!exact && hits.length > 1) return [outcome("warn", `"${query}" matches ${hits.length} decisions; use more of the id (see /router log)`)];
      d = exact ?? hits[0];
    }
    if (!d) return [outcome("warn", query ? `no decision matches "${query}" (see /router log)` : "no routing decision to explain yet")];
    const tiers = this.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    let learned: ExplainView["learned"];
    if (d.classified && d.confidence !== null) {
      const sel = select({ choice: d.classified, confidence: d.confidence, probabilities: d.probabilities }, this.cfg, { bias: d.bias, gates: d.gates }, Math.random, false);
      learned = { choice: sel.adjustedChoice, confidence: sel.adjustedConfidence, gate: sel.gate };
    }
    const id = d.id;
    return explainRows({
      id,
      ts: d.ts,
      trigger: d.trigger,
      dry: d.dryRun === true,
      tiers,
      classification: d.classified && d.confidence !== null ? { judge: d.evaluatorModel, latencyMs: d.latencyMs, choice: d.classified, confidence: d.confidence, probabilities: d.probabilities } : undefined,
      bias: d.bias,
      gates: d.gates,
      learned,
      policy: { minConfidence: this.cfg.routing.minConfidence, onUncertain: this.cfg.routing.onUncertain, onUnavailable: this.cfg.routing.onUnavailable, defaultTier: this.cfg.routing.defaultTier },
      reason: d.reason,
      selectedTier: d.selectedTier,
      resolution: { tried: d.tried, via: d.targetSpec, target: d.targetModelId, thinking: d.thinking, action: d.action, wouldSwitch: d.wouldSwitch, circuit: d.circuit, contextTokens: d.contextTokens },
      outcomes: recs.filter((r): r is OutcomeRecord => r.kind === "outcome" && r.id === id).map((o) => ({ source: o.source, reward: o.reward, note: o.note })),
      excerpt: d.excerpt,
    });
  }

  async judgesView(): Promise<Row[]> {
    let judges: Array<{ id: string; api?: string }> | undefined;
    let listError: string | undefined;
    try {
      judges = await this.client.listJudges();
    } catch (err) {
      listError = (err as Error).message;
    }
    const e = this.cfg.evaluator.omp;
    return judgesRows({ judges, listError, selectors: e.model, answeredBy: this.lastDecision?.evaluatorModel ?? undefined, lastError: this.lastClassifierError, timeoutMs: e.timeoutMs });
  }

  // ── learning signals ─────────────────────────────────────────────────────

  reward(decisionId: string, tier: string, reward: number, source: string, note?: string): OutcomeRecord {
    const o: OutcomeRecord = { v: 1, kind: "outcome", id: decisionId, ts: Date.now(), tier, reward, source, note };
    try {
      this.store.appendJsonl(DECISIONS_FILE, o, this.cfg.logging.maxBytes);
    } catch (err) {
      this.warnOnce(undefined, "store", `cannot write outcomes: ${(err as Error).message}`);
    }
    if (this.cfg.learning.enabled) this.mutateLearning((s) => applyReward(s, this.cfg, tier, reward, source));
    return o;
  }

  /**
   * Change the learning state and save it. `fn` is applied to the state as it is on disk now, under
   * the store's lock, not to this process's copy: several omp processes share the file, and writing a
   * copy loaded minutes ago would erase what the others learned since.
   */
  private mutateLearning(fn: (s: LearningState) => LearningState | void): void {
    try {
      this.learning = this.store.update(LEARNING_FILE, (raw) => {
        const s = parseLearning(raw);
        return fn(s) ?? s;
      });
    } catch (err) {
      // Not persisted (read-only or full disk): still learn for the rest of this process.
      this.learning = fn(this.learning) ?? this.learning;
      this.warnOnce(undefined, "store-learning", `cannot write learning state: ${(err as Error).message}`);
    }
  }

  /** Replace the stored learning state with this process's copy (tests and tools; routing uses mutateLearning). */
  saveLearning(): void {
    const mine = this.learning;
    this.mutateLearning(() => mine);
  }

  /** The user switched models by hand after a routed turn → the routing was likely wrong. */
  private detectOverride(ctx: ExtensionContext): void {
    const p = this.pending;
    if (!p || p.penalized || p.fallbackApplied) return;
    const now = modelKey(ctx.models.current());
    if (now && now !== p.modelKey) {
      p.penalized = true;
      if (this.cfg.learning.overrideNegativeWeight > 0)
        this.reward(p.decisionId, p.tier, -this.cfg.learning.overrideNegativeWeight, "override", `${p.modelKey}→${now}`);
    }
  }

  /** A model the router chose failed: count it against its circuit. Notifies once when the circuit opens. */
  private noteFailure(ctx: ExtensionContext | undefined, key: string, why: string): void {
    if (!this.breaker.failure(key, why)) return;
    this.warnOnce(ctx, `circuit:${key}:${Date.now()}`, `circuit open for ${key} (${why}); routing avoids it for ${Math.round(this.cfg.circuitBreaker.cooldownMs / 1000)}s`);
  }

  /**
   * Provider auto-retry. Blamed on the model only while the session is still on the one the router
   * picked: after a manual /model switch the failure is not the router's.
   */
  onRetry(currentKey?: string, ctx?: ExtensionContext): void {
    const p = this.pending;
    if (!p || p.settled || p.failed) return;
    // The session left the model the router picked (a manual /model mid-turn): whatever is failing now
    // is not the router's doing, so neither its circuit nor its tier's statistics are charged.
    if (currentKey !== undefined && currentKey !== p.modelKey) return;
    p.failed = true;
    this.noteFailure(ctx, p.modelKey, "provider retry");
    if (p.penalized) return;
    p.penalized = true;
    if (this.cfg.learning.retryNegativeWeight > 0)
      this.reward(p.decisionId, p.tier, -this.cfg.learning.retryNegativeWeight, "auto_retry");
  }

  /**
   * omp switched to a fallback model after errors. `event.from` names the model that failed: it is only
   * charged when that is the model the router picked (it may be one the user switched to by hand).
   */
  onFallback(ctx?: ExtensionContext, event?: { from?: unknown }): void {
    const p = this.pending;
    if (!p) return;
    p.fallbackApplied = true;
    if (p.failed || p.settled || typeof event?.from !== "string") return;
    if (!sameModelRef(event.from, p.modelKey)) return;
    p.failed = true;
    this.noteFailure(ctx, p.modelKey, "provider fallback");
  }

  onAgentEnd(messages?: readonly unknown[], currentKey?: string, ctx?: ExtensionContext): void {
    const p = this.pending;
    if (!p || p.settled) return;
    p.settled = true;
    // A turn that ends in an error was not retried to success: not a clean turn, whatever the cause.
    if (endedInError(messages)) {
      if (!p.failed && (currentKey === undefined || currentKey === p.modelKey)) {
        p.failed = true;
        this.noteFailure(ctx, p.modelKey, "turn ended in an error");
      }
      return;
    }
    if (!p.failed && !p.penalized) this.breaker.success(p.modelKey);
    if (!p.penalized && this.cfg.learning.autoPositiveWeight > 0)
      this.reward(p.decisionId, p.tier, this.cfg.learning.autoPositiveWeight, "turn_ok");
    if (this.cfg.learning.judgeScoring && this.active && p.prompt) {
      const job = this.judgeTurn(p, messages).finally(() => this.scoring.delete(job));
      this.scoring.add(job);
    }
  }

  /** Fire-and-forget: scoring must never delay or break the turn. Resolves when the reward is recorded. */
  judgeTurn(p: Pending, messages: readonly unknown[] | undefined): Promise<void> {
    const answer = lastAssistantText(messages);
    if (!p.prompt) return Promise.resolve();
    if (!answer) {
      this.lastClassifierError = "judge scoring: no assistant text in agent_end messages to score";
      return Promise.resolve();
    }
    const L = this.cfg.learning;
    return this.client
      .scoreAnswer(this.cfg, { prompt: p.prompt, answer: excerpt(redact(answer), L.judgeAnswerChars), tier: p.tier })
      .then(({ verdict, model }) => {
        // "adequate" only decays the tier's gate (judge_ok); it never moves bias, so the busiest tier cannot ratchet.
        const reward = verdict === "adequate" ? L.judgeWeight * 0.2 : -L.judgeWeight;
        if (reward !== 0)
          this.reward(p.decisionId, p.tier, reward, verdict === "adequate" ? "judge_ok" : `judge_${verdict}`, model);
      })
      .catch((err: unknown) => {
        this.lastClassifierError = `judge scoring: ${(err as Error)?.message ?? err}`;
      });
  }

  feedback(good: boolean, note?: string): Row[] {
    // Only this session's decisions can be rated: the log also holds other sessions' and other processes'.
    const d = this.lastDecision ?? this.store.readJsonl<DecisionRecord | OutcomeRecord>(DECISIONS_FILE, 200).filter((r): r is DecisionRecord => r.kind === "decision" && r.sessionId === this.sessionId).pop();
    if (!d) return [outcome("warn", "no routing decision to rate yet")];
    if (d.dryRun) return [outcome("warn", `last decision (${d.id}) was a dry run: nothing was routed, so there is nothing to rate`)];
    const tier = d.selectedTier ?? d.classified;
    if (!tier) return [outcome("warn", `last decision (${d.id}) had no tier; nothing to learn`)];
    this.reward(d.id, tier, good ? 1 : -1, "explicit", note);
    if (this.pending?.decisionId === d.id) this.pending.penalized = !good || this.pending.penalized;
    return feedbackRows({ good, tier, rank: Math.max(0, this.cfg.tiers.findIndex((t) => t.name === tier)), count: this.cfg.tiers.length, decisionId: d.id, learn: this.learnTiers(), ...this.learnMeta() });
  }

  private learnMeta(): { enabled: boolean; minSamples: number; lr: number } {
    const l = this.cfg.learning;
    return { enabled: l.enabled, minSamples: l.minSamples, lr: l.lr };
  }

  /** Per-tier learning stats without model resolution. */
  private learnTiers(): TierView[] {
    return this.cfg.tiers.map((t, i) => {
      const st = this.learning.tiers[t.name];
      return { name: t.name, rank: i, candidates: t.model, thinking: t.thinking, bias: st?.bias ?? 0, gate: st?.gate ?? 0, n: st?.n ?? 0, positive: st?.positive ?? 0, negative: st?.negative ?? 0 };
    });
  }

  tierViews(ctx: ExtensionContext): TierView[] {
    const pool = buildPool(ctx.models.list(), this.cfg.models);
    const blocked = this.breaker.blocked();
    return this.learnTiers().map((v, i) => {
      const t = this.cfg.tiers[i];
      const m = resolveTier(t, i, this.cfg, ctx.models, pool, undefined, blocked).model;
      return { ...v, model: m ? modelKey(m) : undefined, thinking: m && this.cfg.models.clampThinking ? effectiveThinking(t.thinking, m) : t.thinking, price: m ? price(m) : undefined };
    });
  }

  // ── subagents ────────────────────────────────────────────────────────────

  /**
   * Remember the assignments of a `task` tool call so each subagent it spawns can be classified on
   * its own work (`routing.routeSubagents.classify`). Flat calls are item 0; batches prefix the
   * shared `context` to every item.
   */
  noteTaskCall(event: { toolName?: string; toolCallId?: string; input?: unknown }): void {
    if (event.toolName !== "task" || !event.toolCallId || !isRecord(event.input)) return;
    const rs = this.cfg.routing.routeSubagents;
    if (!this.active || !rs.enabled || !rs.classify) return;
    const input = event.input;
    const context = typeof input.context === "string" ? input.context.trim() : "";
    const items: unknown[] = Array.isArray(input.tasks) ? input.tasks : [input];
    items.forEach((item, i) => {
      if (!isRecord(item) || typeof item.task !== "string" || !item.task.trim()) return;
      this.taskTexts.set(`${event.toolCallId}:${i}`, [context, item.task.trim()].filter(Boolean).join("\n\n"));
    });
    // Spawns that never happen (a refused call) must not keep text forever.
    for (const k of this.taskTexts.keys()) {
      if (this.taskTexts.size <= MAX_TASK_TEXTS) break;
      this.taskTexts.delete(k);
    }
  }

  /**
   * Model for a subagent spawn. Explicit mappings (byAgentName, then byRole) win; otherwise, with
   * `classify` on, a role-routed `task` spawn is classified on its own assignment and gets that
   * tier's model. A spawn the caller pinned to a model (no role), or with no known assignment, is
   * left unchanged.
   */
  async subagentModel(event: SubagentSpawnLike, ctx?: ExtensionContext): Promise<{ model: string; note: string } | undefined> {
    const rs = this.cfg.routing.routeSubagents;
    const textKey = event.parentToolCallId !== undefined ? `${event.parentToolCallId}:${event.itemIndex ?? 0}` : undefined;
    const text = textKey ? this.taskTexts.get(textKey) : undefined;
    if (textKey) this.taskTexts.delete(textKey);
    if (!this.active || !rs.enabled) return undefined;
    // omp sends the agent name as a string; older builds and tests pass { name }.
    const name = typeof event.agent === "string" ? event.agent : event.agent?.name;
    const role = event.modelRole;
    const raw = (name && Object.hasOwn(rs.byAgentName, name) ? rs.byAgentName[name] : undefined) ?? (role && Object.hasOwn(rs.byRole, role) ? rs.byRole[role] : undefined);
    if (!raw) {
      if (!rs.classify || !text || !ctx || role === undefined) return undefined;
      return this.routeSubagent(text, name ?? "task", ctx);
    }
    if (this.dry) return undefined;
    const tier = this.tier(raw);
    if (tier) {
      // Spawn patterns are post-expansion, so hand the child a concrete provider/id.
      if (!ctx) return undefined;
      const res = resolveTier(tier, this.cfg.tiers.indexOf(tier), this.cfg, ctx.models, undefined, undefined, this.breaker.blocked());
      if (!res.model) {
        this.warnOnce(ctx, `sub:${tier.name}`, `subagent tier "${tier.name}" matched no available model; leaving spawn unchanged`);
        return undefined;
      }
      return { model: modelKey(res.model), note: `autorouter: tier ${tier.name} (${res.via}) → ${modelKey(res.model)}` };
    }
    if (raw.startsWith("@")) {
      const m = ctx?.models.resolve(raw);
      if (!m) {
        this.warnOnce(ctx, `sub:${raw}`, `subagent route "${raw}" did not resolve; leaving spawn unchanged`);
        return undefined;
      }
      return { model: modelKey(m), note: `autorouter: ${raw} → ${modelKey(m)}` };
    }
    return { model: raw, note: `autorouter: mapped → ${raw}` };
  }

  /**
   * Classify one subagent assignment and resolve its tier. The child starts with a fresh context, so
   * only its own assignment is sent to the judge and counted for the fit check. Logged like any
   * decision (trigger `subagent:<agent>`), but it does not become the session's last decision:
   * `/router good|bad` keeps rating what the user asked for.
   */
  private async routeSubagent(text: string, agent: string, ctx: ExtensionContext): Promise<{ model: string; note: string } | undefined> {
    this.syncSession(ctx);
    const epoch = this.epoch;
    const dry = this.dry;
    const params = tierParams(this.learning, this.cfg);
    const state = buildState({ prompt: text, branch: [], historyMessages: 0, stateChars: this.stateChars() });
    const started = Date.now();
    let classification: Classification | undefined;
    let selected: string | null = null;
    let reason: string;
    try {
      classification = await this.client.classify(state, this.cfg);
      this.lastClassifierError = undefined;
      const sel = select(classification, this.cfg, params);
      selected = sel.tier;
      reason = sel.reason;
    } catch (err) {
      const msg = err instanceof ClassifierError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
      this.lastClassifierError = msg;
      reason = `unavailable:${err instanceof ClassifierError ? err.code : "error"}`;
      if (this.cfg.routing.onUnavailable === "default") selected = this.cfg.routing.defaultTier;
    }
    if (this.epoch !== epoch || safeSessionId(ctx) !== this.sessionId) return undefined;
    const tier = this.tier(selected);
    const blocked = this.breaker.blocked();
    const res = tier ? resolveTier(tier, this.cfg.tiers.indexOf(tier), this.cfg, ctx.models, undefined, { contextTokens: Math.ceil(text.length / 4), images: false }, blocked) : undefined;
    if (tier && !res?.model) reason = `unresolved:${res?.tried.join(", ") ?? ""}`;
    const target = res?.model;
    const thinking = target && tier ? (this.cfg.models.clampThinking ? effectiveThinking(tier.thinking, target) : tier.thinking) : undefined;
    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: newId(),
      ts: started,
      sessionId: safeSessionId(ctx),
      trigger: `subagent:${agent}`,
      promptHash: this.store.keyedHash(normalizeForHash(text)),
      excerpt: this.cfg.logging.promptExcerpts ? excerpt(redact(text), this.cfg.logging.excerptChars) : undefined,
      evaluator: classification ? classification.source : "none",
      evaluatorModel: classification?.model ?? null,
      classified: classification?.choice ?? null,
      confidence: classification?.confidence ?? null,
      probabilities: classification?.probabilities ?? null,
      bias: params.bias,
      gates: params.gates,
      selectedTier: selected,
      // The spawn's model is replaced, not the session's: "switch" means the child got this tier's model.
      action: target && !dry ? "switch" : "keep",
      reason,
      targetSpec: res?.via ?? null,
      targetModelId: target ? modelKey(target) : null,
      tried: res?.tried,
      thinking,
      dryRun: dry || undefined,
      wouldSwitch: dry && target ? true : undefined,
      circuit: blocked.size ? [...blocked] : undefined,
      latencyMs: Date.now() - started,
      contextTokens: Math.ceil(text.length / 4),
      rubric: RUBRIC_VERSION,
    };
    this.persist(decision);
    if (!target || dry || !tier) return undefined;
    return { model: modelKey(target), note: `autorouter: ${agent} classified ${tier.name} (${res?.via}) → ${modelKey(target)}` };
  }

  // ── verification ─────────────────────────────────────────────────────────

  /** A tool finished in the main session: a successful edit marks the run as needing verification. */
  noteToolResult(event: { toolName?: string; isError?: boolean }): void {
    if (this.verifyRun && event.toolName && Object.hasOwn(EDIT_TOOLS, event.toolName) && !event.isError) this.verifyRun.dirty = true;
  }

  /**
   * The main agent is about to stop. Run the configured checks; on failure, credit the routed tier
   * with a failure, escalate one tier after `escalateAfter` failures, and hand the agent the failing
   * output as a continuation, up to `maxAttempts` passes per prompt.
   */
  async onSessionStop(ctx: ExtensionContext, signal?: AbortSignal): Promise<{ continue: true; additionalContext: string } | undefined> {
    const v = this.cfg.verify;
    const run = this.verifyRun;
    if (!this.active || this.dry || !v.enabled || !v.commands.length || !run) return undefined;
    if (v.onlyAfterEdits && !run.dirty) return undefined;
    if (run.attempts >= v.maxAttempts) return undefined;
    run.attempts++;
    run.dirty = false;
    const result = await this.runChecks(ctx, signal);
    // The session moved on (/new) or the stop was aborted while the checks ran: nothing to report.
    if (this.verifyRun !== run || signal?.aborted || (!result.ok && result.aborted)) return undefined;
    const weight = this.cfg.learning.verifyWeight;
    if (result.ok) {
      if (run.decisionId && run.tier && weight > 0) this.reward(run.decisionId, run.tier, weight, "verify_pass", `attempt ${run.attempts}`);
      if (ctx.hasUI) ctx.ui.notify(`autorouter: checks pass (attempt ${run.attempts})`, "info");
      this.verifyRun = undefined;
      return undefined;
    }
    const what = `\`${result.command}\` ${result.killed ? "timed out" : `exited with code ${result.code}`}`;
    if (run.decisionId && run.tier && weight > 0) this.reward(run.decisionId, run.tier, -weight, "verify_fail", `${result.command} → ${result.killed ? "timeout" : result.code}`);
    run.failures++;
    if (run.attempts >= v.maxAttempts) {
      this.warnOnce(ctx, `verify:${run.decisionId}:${run.attempts}`, `checks still failing after ${run.attempts} attempt${run.attempts === 1 ? "" : "s"} (${what}); stopping`);
      return undefined;
    }
    let escalated: string | undefined;
    if (v.escalateAfter > 0 && run.failures >= v.escalateAfter) escalated = await this.escalate(run, ctx);
    const lines = [
      VERIFY_MARKER,
      `Verification failed (attempt ${run.attempts} of ${v.maxAttempts}): ${what}.`,
      result.output ? `Output (last ${v.outputChars} characters):\n${result.output}` : "No output.",
      "Find the cause, fix it, and finish the task. The same checks run again when you stop.",
    ];
    if (escalated) lines.push(`(The session moved up to tier ${escalated} for this attempt.)`);
    return { continue: true, additionalContext: lines.join("\n\n") };
  }

  /** Run `verify.commands` in order with `sh -c`; the first failure ends the pass. */
  private async runChecks(ctx: ExtensionContext, signal?: AbortSignal): Promise<CheckResult> {
    const v = this.cfg.verify;
    for (const command of v.commands) {
      let r: { stdout: string; stderr: string; code: number; killed: boolean };
      try {
        r = await this.pi.exec("sh", ["-c", command], { timeout: v.timeoutMs, cwd: ctx.cwd, signal });
      } catch (err) {
        return { ok: false, command, code: -1, killed: false, output: `could not run: ${(err as Error)?.message ?? err}`, aborted: signal?.aborted };
      }
      if (signal?.aborted) return { ok: false, command, code: r.code, killed: r.killed, output: "", aborted: true };
      if (r.code !== 0 || r.killed) {
        const out = [r.stdout, r.stderr].map((x) => String(x ?? "").trimEnd()).filter(Boolean).join("\n");
        return { ok: false, command, code: r.code, killed: r.killed, output: out.length > v.outputChars ? `…${out.slice(-v.outputChars)}` : out };
      }
    }
    return { ok: true };
  }

  /**
   * Move the session one tier above the run's tier, logged as a decision (trigger `verify`) that
   * later verification results are credited to. Returns "tier (provider/id)", or undefined when
   * there is no tier above, no model fits, or the switch was refused.
   */
  private async escalate(run: VerifyRun, ctx: ExtensionContext): Promise<string | undefined> {
    const i = this.cfg.tiers.findIndex((t) => t.name === run.tier);
    const next = i >= 0 ? this.cfg.tiers[i + 1] : undefined;
    if (!next) return undefined;
    const currentKey = modelKey(ctx.models.current()) || undefined;
    const contextTokens = ctx.getContextUsage()?.tokens ?? 0;
    const blocked = this.breaker.blocked();
    const res = resolveTier(next, i + 1, this.cfg, ctx.models, undefined, { contextTokens, images: false, currentKey }, blocked);
    if (!res.model) return undefined;
    try {
      await this.apply(res.model, next, ctx);
    } catch (err) {
      this.noteFailure(ctx, modelKey(res.model), `switch failed: ${(err as Error)?.message ?? err}`);
      return undefined;
    }
    const target = modelKey(res.model);
    if (modelKey(ctx.models.current()) !== target) return undefined;
    const params = tierParams(this.learning, this.cfg);
    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: newId(),
      ts: Date.now(),
      sessionId: safeSessionId(ctx),
      trigger: "verify",
      promptHash: "",
      evaluator: "none",
      evaluatorModel: null,
      classified: null,
      confidence: null,
      probabilities: null,
      bias: params.bias,
      gates: params.gates,
      selectedTier: next.name,
      action: "switch",
      reason: `escalate:verify_fail ${run.tier}→${next.name}`,
      targetSpec: res.via,
      targetModelId: target,
      tried: res.tried,
      thinking: this.cfg.models.clampThinking ? effectiveThinking(next.thinking, res.model) : next.thinking,
      latencyMs: 0,
      contextTokens,
      rubric: RUBRIC_VERSION,
    };
    this.persist(decision);
    this.lastDecision = decision;
    // The next prompt must not read this switch as a manual override of the previous decision.
    this.pending = { decisionId: decision.id, tier: next.name, modelKey: target, penalized: false, settled: false, fallbackApplied: false, failed: false };
    run.decisionId = decision.id;
    run.tier = next.name;
    run.failures = 0;
    this.updateStatus(ctx, decision);
    if (ctx.hasUI) ctx.ui.notify(`autorouter: checks failing, moving up to ${next.name} → ${target}`, "warning");
    return `${next.name} (${target})`;
  }

  modelsView(ctx: ExtensionContext): Row[] {
    const all = ctx.models.list();
    const pool = buildPool(all, this.cfg.models);
    const tiers = this.tierViews(ctx);
    const assigned = new Map<string, Array<{ name: string; rank: number }>>();
    for (const t of tiers) if (t.model) assigned.set(t.model, [...(assigned.get(t.model) ?? []), { name: t.name, rank: t.rank }]);
    return modelsRows({
      pool: pool.map((m) => ({ key: modelKey(m), price: price(m), contextWindow: m.contextWindow, efforts: m.thinking?.efforts?.join("/") ?? (m.reasoning ? "reasoning" : "-"), tiers: assigned.get(modelKey(m)) ?? [] })),
      totalAvailable: all.length,
      filters: this.cfg.models,
      tiers,
    });
  }

  /** Persist one edit to the user config file and reload. Returns validation warnings for the edited section. */
  applyChange(change: UiChange): string[] {
    const file = configPath();
    const user = readUserConfig(file);
    const snapshot: HistoryEntry | undefined = this.history && { label: describeChange(change, this.cfg.tiers.map((t) => t.name)), user: structuredClone(user) };
    let scope: string;
    const baseline = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user)).warnings;
    // `tiers.0.thinking` with no tiers in the file edits the effective tiers, not a list made of that one field.
    if ((change.kind === "set" || change.kind === "unset") && /^tiers(\.|$)/.test(change.path) && user.tiers === undefined) user.tiers = structuredClone(this.cfg.tiers);
    if (change.kind === "set") {
      setPath(user, change.path, change.value);
      scope = change.path;
    } else if (change.kind === "unset") {
      unsetPath(user, change.path);
      scope = change.path;
    } else if (change.kind !== "tier") {
      const tiers = structuredClone(this.cfg.tiers);
      const failure = this.tierStructure(change, tiers, user, snapshot);
      if (failure !== undefined) return failure ? [failure] : [];
      user.tiers = tiers;
      scope = "tiers";
    } else {
      const tiers = structuredClone(this.cfg.tiers);
      const t = tiers[change.index];
      const p = change.patch;
      if (p.model) t.model = p.model;
      if (p.thinking) t.thinking = p.thinking;
      if (p.criteria) t.criteria = p.criteria;
      if (p.select) t.select = { ...t.select, ...p.select };
      user.tiers = tiers;
      scope = "tiers";
    }
    const { warnings } = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user));
    // A change that makes the router discard a whole section (fewer than two valid tiers, a section of the
    // wrong type) is refused rather than written: the file would silently stop meaning what it says.
    const fatal = warnings.filter((x) => FATAL_CONFIG_WARNING.test(x) && !baseline.includes(x));
    if (fatal.length) return [`not saved: ${fatal[0]}`];
    writeUserConfig(file, user);
    if (snapshot) this.history?.push(snapshot);
    this.reload();
    return warnings.filter((w) => w.startsWith(scope.split(".")[0]));
  }

  /** Changes made while the editor is open, newest last; undefined outside the editor. */
  private history: HistoryEntry[] | undefined;

  beginHistory(): void {
    this.history = [];
  }

  endHistory(): void {
    this.history = undefined;
  }

  undoDepth(): number {
    return this.history?.length ?? 0;
  }

  /** Put back the config file and learned stats as they were before the latest editor change. */
  undoChange(): string | undefined {
    const snap = this.history?.pop();
    if (!snap) return undefined;
    writeUserConfig(configPath(), snap.user);
    // Only the stats the change itself moved are put back; everything learned since stays.
    const learn = snap.learn;
    if (learn?.kind === "rename") this.mutateLearning((s) => moveStats(s, learn.to, learn.from));
    else if (learn?.kind === "delete") {
      this.mutateLearning((s) => {
        if (!Object.hasOwn(s.tiers, learn.name)) s.tiers[learn.name] = learn.stats;
      });
    }
    this.reload();
    return snap.label;
  }

  /**
   * Add, rename, delete or reorder tiers in `tiers` (a copy of the effective list), repointing what
   * refers to a tier by name: routing.defaultTier, subagent mappings and learned stats. Returns a
   * refusal message, "" for a no-op, or undefined when `tiers`/`user` were edited.
   */
  private tierStructure(change: Exclude<UiChange, { kind: "set" | "unset" | "tier" }>, tiers: TierConfig[], user: Record<string, unknown>, undo?: HistoryEntry): string | undefined {
    const names = tiers.map((t) => t.name);
    const retarget = (from: string, to: string): void => {
      if (this.cfg.routing.defaultTier === from) setPath(user, "routing.defaultTier", to);
      const rs = this.cfg.routing.routeSubagents;
      for (const key of ["byRole", "byAgentName"] as const) {
        const map = rs[key];
        if (Object.values(map).includes(from)) setPath(user, `routing.routeSubagents.${key}`, Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v === from ? to : v])));
      }
    };
    switch (change.kind) {
      case "addTier": {
        const bad = tierNameError(change.name, names);
        if (bad) return bad;
        const base = DEFAULT_CONFIG.tiers[0];
        tiers.push({ name: change.name, model: ["auto"], select: { ...structuredClone(base.select), requireReasoning: false }, thinking: "medium", criteria: `Tier ${change.name}.` });
        return undefined;
      }
      case "renameTier": {
        const old = tiers[change.index]?.name;
        if (old === undefined) return "no such tier";
        if (old === change.name) return "";
        const bad = tierNameError(change.name, names, change.index);
        if (bad) return bad;
        const to = change.name;
        tiers[change.index].name = to;
        retarget(old, to);
        this.mutateLearning((s) => moveStats(s, old, to));
        if (undo) undo.learn = { kind: "rename", from: old, to };
        return undefined;
      }
      case "deleteTier": {
        if (tiers.length <= 2) return "the router needs at least 2 tiers";
        const [gone] = tiers.splice(change.index, 1);
        if (!gone) return "no such tier";
        retarget(gone.name, tiers[Math.min(change.index, tiers.length - 1)].name);
        this.mutateLearning((s) => {
          if (!Object.hasOwn(s.tiers, gone.name)) return;
          if (undo) undo.learn = { kind: "delete", name: gone.name, stats: s.tiers[gone.name] };
          delete s.tiers[gone.name];
        });
        return undefined;
      }
      case "moveTier": {
        const j = change.index + change.dir;
        if (!tiers[change.index] || !tiers[j]) return "";
        [tiers[change.index], tiers[j]] = [tiers[j], tiers[change.index]];
        return undefined;
      }
    }
  }

  /** The interactive model/settings editor (TUI only). Returns the number of saved edits. */
  async configure(ctx: ExtensionContext, loadView: () => Promise<ViewModule | undefined> = () => import("./configview.tsx")): Promise<number> {
    const host: ConfigUiHost = {
      cfg: () => this.cfg,
      catalog: () => ctx.models.list(),
      facade: () => ctx.models,
      currentKey: () => modelKey(ctx.models.current()),
      judges: () => this.client.listJudges(),
      judgeStatus: () => ({ answeredBy: this.lastDecision?.evaluatorModel ?? undefined, error: this.lastClassifierError }),
      apply: (c) => this.applyChange(c)[0],
      undo: () => this.undoChange(),
      undoDepth: () => this.undoDepth(),
    };
    let changes = 0;
    let failure: unknown;
    this.beginHistory();
    try {
      // The JSX runtime only exists inside the omp host; without it the panel still works, keys only.
      const nodes = await loadView().catch(() => undefined);
      await ctx.ui.custom<undefined>(
        (tui, theme, _kb, done) => {
          const make = (requestRender: () => void): GuardedView => {
            const view: ConfigUi = new ConfigUi(host, theme, () => tui.size(), requestRender, () => {
              changes = view.changes;
              done(undefined);
            });
            return guardView(view, (err) => {
              failure = err;
              changes = view.changes;
              done(undefined);
            });
          };
          if (nodes) {
            try {
              return nodes.configNode(make);
            } catch {
              // Fall through to the plain rows object.
            }
          }
          const view = make(() => tui.requestRender());
          return { render: (w: number) => view.render(w), handleInput: (d: string) => view.handleInput(d) };
        },
        { overlay: true, mouse: "click" },
      );
      if (failure !== undefined) throw new Error(`the editor closed after an error: ${(failure as Error)?.message ?? failure}${changes ? ` (${changes} earlier change${changes === 1 ? " is" : "s are"} saved)` : ""}`);
    } finally {
      // Whatever happened to the overlay, the undo history must not outlive it.
      this.endHistory();
      this.updateStatus(ctx);
    }
    return changes;
  }

  // ── /router command ──────────────────────────────────────────────────────

  async command(args: string, ctx: ExtensionContext): Promise<Row[] | string> {
    const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
    switch (sub) {
      case "status":
        return statusRows(this.statusView(ctx));
      case "models": {
        if (rest[0] === "list" || ctx.mode !== "tui" || !ctx.hasUI) return this.modelsView(ctx);
        const n = await this.configure(ctx);
        return n ? `autorouter: ${n} setting${n === 1 ? "" : "s"} saved to ${configPath()}` : "";
      }
      case "judges":
        return this.judgesView();
      case "dryrun": {
        if (rest[0] === "on" || rest[0] === "off") this.sessionDry = rest[0] === "on";
        else if (rest[0] !== undefined) return [outcome("warn", "usage: /router dryrun [on|off]")];
        return dryRunRows({ dry: this.dry, fromConfig: this.sessionDry === undefined });
      }
      case "breaker":
        return this.breakerView(rest);
      case "explain":
        return this.explainView(rest[0]);
      case "on":
      case "off": {
        this.sessionEnabled = sub === "on";
        if (sub === "on" && !this.cfg.enabled) return "routing is disabled in config (enabled: false); use `/router config set enabled true`";
        this.updateStatus(ctx);
        return `routing ${sub} for this session`;
      }
      case "reload":
        this.reload();
        this.updateStatus(ctx);
        return reloadRows(configPath(), this.warnings);
      case "config":
        return this.configCommand(rest);
      case "test":
        return this.testCommand(rest.join(" "), ctx);
      case "log":
        return this.logView(Number.parseInt(rest[0] ?? "10", 10) || 10);
      case "feedback":
      case "good":
      case "bad": {
        const verdict = sub === "feedback" ? rest.shift() : sub;
        if (verdict !== "good" && verdict !== "bad") return [outcome("warn", "usage: /router feedback good|bad [note]")];
        return this.feedback(verdict === "good", rest.join(" ") || undefined);
      }
      case "learn":
        return this.learnCommand(rest);
      case "backtest":
        return this.backtestCommand(rest);
      case "help":
        return helpRows();
      default:
        return helpRows(outcome("warn", `unknown subcommand "${sub}"`));
    }
  }

  /** Data behind `/router status`; rendered with colors in the TUI and as text elsewhere. */
  statusView(ctx: ExtensionContext): StatusView {
    const d = this.lastDecision;
    const e = this.cfg.evaluator.omp;
    return {
      state: this.active ? "on" : this.cfg.enabled ? "off-session" : "off-config",
      evaluator: { selectors: e.model, timeoutMs: e.timeoutMs, answeredBy: d?.evaluatorModel ?? undefined, error: this.lastClassifierError },
      current: { model: modelKey(ctx.models.current()), thinking: String(this.pi.getThinkingLevel() ?? "–") },
      tiers: this.tierViews(ctx),
      routing: {
        minConfidence: this.cfg.routing.minConfidence,
        onUncertain: this.cfg.routing.onUncertain,
        onUnavailable: this.cfg.routing.onUnavailable,
        defaultTier: this.cfg.routing.defaultTier,
        dryRun: this.dry,
      },
      breaker: this.breaker.snapshot(),
      learning: { enabled: this.cfg.learning.enabled, minSamples: this.cfg.learning.minSamples, judgeScoring: this.cfg.learning.judgeScoring },
      last: d && {
        tier: d.selectedTier,
        classified: d.classified,
        confidence: d.confidence,
        action: d.action,
        target: d.targetModelId,
        reason: d.reason,
        latencyMs: d.latencyMs,
        dry: d.dryRun,
        wouldSwitch: d.wouldSwitch,
      },
      paths: { config: configPath(), state: this.store.dir },
      warnings: this.warnings,
    };
  }

  configCommand(rest: string[]): Row[] {
    const [op = "show", p, ...v] = rest;
    const file = configPath();
    const usage = (t: string): Row[] => [outcome("warn", `usage: /router config ${t}`)];
    if (op === "show") return [kv("file", seg(file, "dim")), BLANK, ...jsonRows(p ? getPath(this.cfg, p) : this.cfg)];
    if (op === "path") return [kv("file", seg(file, "dim"))];
    if (op !== "set" && op !== "unset") return usage("show [path] | set <path> <value> | unset <path> | path");
    if (!p) return usage(op === "set" ? "set <dotted.path> <json|value>" : "unset <dotted.path>");
    if (op === "set") {
      if (!v.length) return usage("set <dotted.path> <json|value>");
      const warnings = this.applyChange({ kind: "set", path: p, value: parseCliValue(v.join(" ")) });
      return configChangeRows({ op, path: p, value: getPath(this.cfg, p), file, warnings });
    }
    if (getPath(readUserConfig(file), p) === undefined) return [outcome("warn", `${p} is not set in ${file}`)];
    return configChangeRows({ op, path: p, file, warnings: this.applyChange({ kind: "unset", path: p }) });
  }

  async testCommand(prompt: string, ctx: ExtensionContext): Promise<Row[]> {
    if (!prompt) return [outcome("warn", "usage: /router test <prompt>   (classifies without switching)")];
    const state = buildState({ prompt, branch: [], historyMessages: 0, stateChars: this.stateChars() });
    const tiers = this.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    try {
      const c = await this.client.classify(state, this.cfg, { noCache: true });
      const sel = select(c, this.cfg, tierParams(this.learning, this.cfg), Math.random, false);
      const tier = this.tier(sel.tier);
      const res = tier ? resolveTier(tier, this.cfg.tiers.indexOf(tier), this.cfg, ctx.models) : undefined;
      return testRows({
        prompt,
        tiers,
        result: {
          judge: c.source,
          latencyMs: c.latencyMs,
          choice: c.choice,
          confidence: c.confidence,
          probabilities: c.probabilities ?? null,
          adjustedChoice: sel.adjustedChoice,
          adjustedConfidence: sel.adjustedConfidence,
          gate: sel.gate,
          reason: sel.reason,
          target: res?.model ? modelKey(res.model) : undefined,
          thinking: tier && res?.model ? (this.cfg.models.clampThinking ? effectiveThinking(tier.thinking, res.model) : tier.thinking) : undefined,
        },
      });
    } catch (err) {
      return testRows({ prompt, tiers, error: `${err instanceof ClassifierError ? `${err.code}: ` : ""}${(err as Error)?.message ?? err}` });
    }
  }

  logView(n: number): Row[] {
    const recs = this.store.readJsonl<DecisionRecord | OutcomeRecord>(DECISIONS_FILE, Math.max(1, n) * 3);
    const decisions = recs.filter((r): r is DecisionRecord => r.kind === "decision").slice(-n);
    const outcomes = new Map<string, number>();
    for (const r of recs) if (r.kind === "outcome") outcomes.set(r.id, (outcomes.get(r.id) ?? 0) + r.reward);
    const entries: LogEntry[] = decisions.map((d) => ({
      ts: d.ts,
      id: d.id,
      tier: d.selectedTier,
      tierRank: Math.max(0, this.cfg.tiers.findIndex((t) => t.name === d.selectedTier)),
      classified: d.classified,
      confidence: d.confidence,
      action: d.action,
      target: d.targetModelId,
      reason: d.reason,
      latencyMs: d.latencyMs,
      reward: outcomes.get(d.id),
      dry: d.dryRun,
      wouldSwitch: d.wouldSwitch,
    }));
    return logRows(entries, this.cfg.tiers.length, this.store.file(DECISIONS_FILE));
  }

  learnCommand(rest: string[]): Row[] {
    const op = rest[0] ?? "show";
    const show = (message?: Row): Row[] => learnRows({ tiers: this.learnTiers(), ...this.learnMeta(), message });
    if (op === "show") return show();
    if (op === "reset") {
      this.mutateLearning(() => emptyLearning());
      return show(outcome("ok", "learning state reset"));
    }
    if (op === "rebuild") {
      const outcomes = this.store.readJsonl<DecisionRecord | OutcomeRecord>(DECISIONS_FILE).filter((r): r is OutcomeRecord => r.kind === "outcome");
      this.mutateLearning(() => replayOutcomes(outcomes, this.cfg));
      return show(outcome("ok", `rebuilt from ${outcomes.length} outcomes`));
    }
    return [outcome("warn", "usage: /router learn [show|reset|rebuild]")];
  }

  async backtestCommand(rest: string[]): Promise<Row[]> {
    const live = rest.includes("--live");
    const corpus = rest.includes("--corpus");
    const li = rest.indexOf("--limit");
    const limit = li >= 0 ? Number.parseInt(rest[li + 1] ?? "", 10) || undefined : undefined;
    const recs = this.store.readJsonl<DecisionRecord | OutcomeRecord>(DECISIONS_FILE);
    let decisions = recs.filter((r): r is DecisionRecord => r.kind === "decision");
    if (limit) decisions = decisions.slice(-limit);
    const outcomes = recs.filter((r): r is OutcomeRecord => r.kind === "outcome");
    const tiers = this.cfg.tiers.map((t) => t.name);
    const classify = (s: SystemOneState) => this.client.classify(s, this.cfg);

    const sections = [`# autorouter backtest ${new Date().toISOString()}`, ""];
    const offline = offlineBacktest(decisions, outcomes, this.cfg, tierParams(this.learning, this.cfg));
    sections.push(renderOffline(offline, this.cfg), "");
    let liveReport: LiveReport | undefined;
    if (live) {
      liveReport = await liveBacktest(decisions, this.cfg, classify);
      sections.push(renderLive("Live re-classification of logged excerpts", liveReport, tiers), "");
    }
    let corpusReport: CorpusReport | undefined;
    let corpusItems = 0;
    if (corpus) {
      const items = this.store.readJsonl<CorpusItem>(CORPUS_FILE);
      corpusItems = items.length;
      corpusReport = await corpusBacktest(items, this.cfg, classify);
      sections.push(renderLive(`Corpus (${this.store.file(CORPUS_FILE)})`, corpusReport, tiers, corpusReport.labeled), "");
    }
    const reportFile = this.store.writeText(`backtest-${new Date().toISOString().replace(/[:.]/g, "-")}.md`, sections.join("\n"));
    return backtestRows({
      offline,
      live: liveReport,
      corpus: corpusReport,
      tiers,
      corpusFile: this.store.file(CORPUS_FILE),
      corpusEmpty: corpus && !corpusItems,
      liveNeedsExcerpts: !!liveReport && !liveReport.attempted,
      reportFile,
    });
  }
}

/** Text of the last assistant message in an agent_end `messages` array. */
/** The turn's last assistant message stopped with an error (not a user abort, not a length cut-off). */
export function endedInError(messages: readonly unknown[] | undefined): boolean {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (isRecord(m) && m.role === "assistant") return m.stopReason === "error";
  }
  return false;
}

/** `from` as omp names a model ("provider/id" or a bare id, optionally `:thinking`) is the router's "provider/id" key. */
function sameModelRef(from: string, key: string): boolean {
  const f = from.trim().toLowerCase().replace(/:(?:minimal|low|medium|high|xhigh|max|off|auto)$/, "");
  const k = key.toLowerCase();
  return f === k || f === k.slice(k.indexOf("/") + 1);
}

export function lastAssistantText(messages: readonly unknown[] | undefined): string {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (!isRecord(m) || m.role !== "assistant") continue;
    const text = contentText(m.content).text;
    if (text) return text;
  }
  return "";
}

function safeSessionId(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager.getSessionId() ?? "";
  } catch {
    return "";
  }
}

/** Short human label of a config edit, for \"undid: …\" messages. */
function describeChange(c: UiChange, tierNames: readonly string[]): string {
  switch (c.kind) {
    case "set":
      return `${c.path} = ${JSON.stringify(c.value)}`;
    case "unset":
      return `reset ${c.path}`;
    case "tier":
      return `${tierNames[c.index] ?? "tier"}: ${Object.entries(c.patch).flatMap(([k, v]) => (k === "select" && v && typeof v === "object" ? Object.keys(v) : [k])).join(", ")}`;
    case "addTier":
      return `new tier ${c.name}`;
    case "renameTier":
      return `rename ${tierNames[c.index] ?? "tier"} → ${c.name}`;
    case "deleteTier":
      return `delete tier ${tierNames[c.index] ?? ""}`;
    case "moveTier":
      return `move ${tierNames[c.index] ?? "tier"} ${c.dir > 0 ? "up" : "down"}`;
  }
}

function describe(d: DecisionRecord): string {
  const conf = d.confidence !== null ? ` ${d.confidence.toFixed(2)}` : "";
  const target = d.action === "switch" ? `→${d.targetModelId}` : "=keep";
  return `${d.classified ?? "?"}${conf} ${d.selectedTier ?? "-"}${target} ${d.latencyMs}ms`;
}

interface SettingHandle {
  get(scope: unknown): unknown;
  override(scope: unknown, value: unknown): void;
}

/**
 * Put extension statuses (`ctx.ui.setStatus`) inside omp's status line instead of a separate footer
 * row: the active preset is re-expressed as `custom` with the `status` segment right after `model`,
 * keeping the preset's own segments and segment options, and the footer copy is turned off.
 * Runtime-only overrides (never persisted), applied while the extension loads because the status
 * line reads its layout before any session event.
 *
 * omp's settings registry and preset table only resolve inside the omp runtime, so they are
 * imported here rather than statically: the pure modules and tests load without omp.
 */
async function weaveStatusSegment(pi: ExtensionAPI): Promise<void> {
  let lookup: (id: string) => SettingHandle | undefined;
  let presets: Record<string, PresetLayout> = {};
  try {
    ({ lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry"));
  } catch {
    return;
  }
  try {
    ({ STATUS_LINE_PRESETS: presets } = await import("@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets"));
  } catch {
    // Without the preset table, `custom` and the settings' own segment lists still weave correctly.
  }
  const scope = pi.pi?.settings;
  const [preset, left, right, options, hookFooter] = ["preset", "leftSegments", "rightSegments", "segmentOptions", "showHookStatus"].map((k) =>
    lookup(`statusLine.${k}`),
  );
  if (!scope || !preset || !left || !right || !options || !hookFooter) return;
  const weave = wovenLayout(
    String(preset.get(scope)),
    presets,
    {
      leftSegments: (left.get(scope) as string[] | undefined) ?? [],
      rightSegments: (right.get(scope) as string[] | undefined) ?? [],
      segmentOptions: (options.get(scope) as Record<string, Record<string, unknown>> | undefined) ?? {},
    },
  );
  // Unknown layout: keep the bar as is, and keep the footer row so the chip stays visible.
  if (weave.kind === "unknown") return;
  if (weave.kind === "woven") {
    left.override(scope, weave.layout.leftSegments);
    right.override(scope, weave.layout.rightSegments);
    options.override(scope, weave.layout.segmentOptions);
    preset.override(scope, "custom");
  }
  // Every extension's status now renders inline in the `status` segment, so the footer copy goes.
  if (hookFooter.get(scope) !== false) hookFooter.override(scope, false);
}

export default async function autorouter(pi: ExtensionAPI): Promise<void> {
  try {
    if (loadConfig(configPath()).config.enabled) await weaveStatusSegment(pi);
  } catch (err) {
    // The status-line weave is cosmetic; the router and /router must register regardless.
    pi.logger?.warn?.(`autorouter: status line not woven: ${(err as Error)?.message}`);
  }
  registerAutorouter(pi);
}

/** Wires the router into the host; `opts` is the test seam for the classifier transport. */
export function registerAutorouter(pi: ExtensionAPI, opts: { gateway?: GatewayTransport } = {}): void {
  let router: Autorouter | undefined;
  const get = (): Autorouter => {
    router ??= new Autorouter(pi, opts);
    return router;
  };

  pi.setLabel?.("Autorouter");

  pi.registerMessageRenderer?.(REPORT_TYPE, (message: { details?: { rows?: Row[] } }, _opts: unknown, theme: ChipTheme) => {
    const rows = storedRows(message.details?.rows);
    if (!rows) return undefined;
    // One leading space; the rows themselves never exceed the remaining width.
    return { render: (width: number) => renderRows(rows, theme, Math.max(1, width - 1)).map((r) => ` ${r}`) };
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const r = get();
      if (ctx.agent?.kind !== "main") return;
      r.syncSession(ctx);
      r.updateStatus(ctx);
      r.warmEvaluator();
      if (r.warnings.length && ctx.hasUI) ctx.ui.notify(`autorouter config warnings:\n- ${r.warnings.join("\n- ")}`, "warning");
    } catch (err) {
      pi.logger?.error?.(`autorouter session_start: ${(err as Error)?.message}`);
    }
  });

  pi.on("input", async (event, ctx) => {
    try {
      const r = get();
      if (ctx.agent?.kind !== "main") return undefined;
      r.syncSession(ctx);
      if (!r.cfg.routing.routeWhileStreaming && !ctx.isIdle()) {
        r.markSkipped(event.text ?? "");
        return undefined;
      }
      await r.route(event.text ?? "", ctx, `input:${event.source ?? "?"}`, (event.images?.length ?? 0) > 0);
    } catch (err) {
      pi.logger?.error?.(`autorouter input: ${(err as Error)?.message}`);
    }
    return undefined;
  });

  // Print/ACP prompts bypass `input`; this catches them (dedupe skips prompts `input` already routed).
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      if (event.reason === "revive") return undefined;
      await get().route(event.prompt ?? "", ctx, "before_agent_start", (event.images?.length ?? 0) > 0);
    } catch (err) {
      pi.logger?.error?.(`autorouter before_agent_start: ${(err as Error)?.message}`);
    }
    return undefined;
  });

  pi.on("before_subagent_spawn", async (event, ctx) => {
    try {
      return await get().subagentModel(event, ctx);
    } catch (err) {
      pi.logger?.error?.(`autorouter before_subagent_spawn: ${(err as Error)?.message}`);
      return undefined;
    }
  });

  // `task` assignments, so each subagent can be classified on its own step (routeSubagents.classify).
  pi.on("tool_call", (event, _ctx) => {
    try {
      get().noteTaskCall(event);
    } catch (err) {
      pi.logger?.error?.(`autorouter tool_call: ${(err as Error)?.message}`);
    }
    return undefined;
  });
  pi.on("tool_result", (event, ctx) => {
    try {
      if (ctx.agent?.kind === "main") get().noteToolResult(event);
    } catch (err) {
      pi.logger?.error?.(`autorouter tool_result: ${(err as Error)?.message}`);
    }
    return undefined;
  });
  pi.on("session_stop", async (event, ctx) => {
    try {
      if (ctx.agent && ctx.agent.kind !== "main") return undefined;
      return await get().onSessionStop(ctx, event.signal);
    } catch (err) {
      pi.logger?.error?.(`autorouter session_stop: ${(err as Error)?.message}`);
      return undefined;
    }
  });

  pi.on("auto_retry_start", (_event, ctx) => {
    if (ctx.agent?.kind !== "main") return;
    try {
      get().onRetry(modelKey(ctx.models.current()), ctx);
    } catch {}
  });
  pi.on("retry_fallback_applied", (event, ctx) => {
    if (ctx.agent?.kind !== "main") return;
    try {
      get().onFallback(ctx, event);
    } catch (err) {
      pi.logger?.error?.(`autorouter retry_fallback_applied: ${(err as Error)?.message}`);
    }
  });
  pi.on("agent_end", (event, ctx) => {
    if (ctx.agent?.kind !== "main") return;
    try {
      get().onAgentEnd(event.messages, modelKey(ctx.models.current()), ctx);
    } catch {}
  });
  pi.on("session_shutdown", async () => {
    try {
      await router?.shutdown();
    } catch (err) {
      pi.logger?.error?.(`autorouter session_shutdown: ${(err as Error)?.message}`);
    }
  });

  pi.registerCommand("router", {
    description: "Auto model router: status, config, test, feedback, learning, backtest",
    handler: async (args, ctx) => {
      let result: Row[] | string;
      try {
        result = await get().command(args ?? "", ctx);
      } catch (err) {
        result = `autorouter error: ${(err as Error)?.message ?? err}`;
      }
      try {
        if (typeof result === "string") {
          if (result) ctx.ui.notify(result, "info");
          return;
        }
        // Plain text is the fallback for hosts without the renderer; the TUI draws the rows with colors.
        pi.sendMessage({ customType: REPORT_TYPE, content: `\`\`\`\n${plainRows(result)}\n\`\`\``, details: { rows: result }, display: true, excludeFromContext: true });
      } catch (err) {
        pi.logger?.error?.(`autorouter /router: ${(err as Error)?.message}`);
      }
    },
  });
}
