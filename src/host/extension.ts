// omp-autorouter: classify each user prompt with an omp judge model (System One)
// and switch the session model + thinking level to the configured tier. Learns per-tier bias and
// confidence gates from feedback, and backtests routing against logged decisions or a corpus.

import type { ExtensionAPI, ExtensionContext, ExtensionRender } from "@oh-my-pi/pi-coding-agent";
import type { CorpusReport, LiveReport } from "../domain/backtest.ts";
import { corpusBacktest, liveBacktest, offlineBacktest, rewardsById } from "../domain/backtest.ts";
import { CircuitBreaker } from "../domain/breaker.ts";
import type { DecisionReason } from "../domain/codes.ts";
import { formatCandidate, parseReason } from "../domain/codes.ts";
import type { AutorouterConfig, ChangeResult, ConfigChange, TierConfig } from "../domain/config.ts";
import {
  DEFAULT_CONFIG,
  RUBRIC_VERSION,
  defaultSelect,
  deepMerge,
  getPath,
  parseCliValue,
  setPath,
  tierNameError,
  unsetPath,
  validateConfig,
  warningText,
} from "../domain/config.ts";
import { ClassifierError, SystemOneClient } from "../domain/evaluator.ts";
import type { LearningState, TierStats } from "../domain/learning.ts";
import {
  applyReward,
  emptyLearning,
  parseLearning,
  replayOutcomes,
  serializeLearning,
  tierParams,
} from "../domain/learning.ts";
import type { SwitchNeeds } from "../domain/models.ts";
import { buildPool, modelKey, price, resolveTier, tierThinking } from "../domain/models.ts";
import { select } from "../domain/policy.ts";
import { parseCorpusItem, parseLogRecord } from "../domain/records.ts";
import type { BranchEntryLike } from "../domain/state.ts";
import { buildState, contentText } from "../domain/state.ts";
import { errorMessage, excerpt, hash64, isRecord, normalizeForHash, redact } from "../domain/textutil.ts";
import type { GatewayTransport } from "../domain/transport.ts";
import { THINKING_LEVELS } from "../domain/types.ts";
import type {
  Classification,
  DecisionRecord,
  LoggedDecision,
  OutcomeRecord,
  SystemOneState,
  ThinkingLevel,
} from "../domain/types.ts";
import { configPath, loadConfig, readUserConfig, stateDir, writeUserConfig } from "../infra/configfile.ts";
import { StdioGateway, defaultGatewayCommand } from "../infra/gateway.ts";
import { CORPUS_FILE, DECISIONS_FILE, LEARNING_FILE, Store } from "../infra/store.ts";
import { system } from "../infra/system.ts";
import { renderLive, renderOffline } from "../view/backtestmd.ts";
import type { ConfigUiHost, GuardedView } from "../view/configui.ts";
import { ConfigUi, guardView } from "../view/configui.ts";
import type { ChipTheme, Row } from "../view/report.ts";
import { BLANK, jsonRows, kv, outcome, plainRows, renderRows, seg, storedRows } from "../view/report.ts";
import type { ExplainView, LogEntry, TierView } from "../view/reports.ts";
import {
  backtestRows,
  breakerRows,
  configChangeRows,
  dryRunRows,
  explainRows,
  feedbackRows,
  helpRows,
  judgesRows,
  learnRows,
  logRows,
  modelsRows,
  reloadRows,
  testRows,
} from "../view/reports.ts";
import type { ChipState, PresetLayout } from "../view/statusbar.ts";
import { renderChip, wovenLayout } from "../view/statusbar.ts";
import type { StatusView } from "../view/statusview.ts";
import { statusRows } from "../view/statusview.ts";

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
  configNode(make: (requestRender: () => void) => GuardedView): ExtensionRender;
}

/** omp's own model object: what `ctx.models` returns and `pi.setModel` takes. */
type HostModel = Parameters<ExtensionAPI["setModel"]>[0];

/**
 * The level `pi.setThinkingLevel` is declared to take. omp's session also accepts "auto" (its
 * ConfiguredThinkingLevel), which the extension API's parameter type leaves out as of omp 19.4.10.
 */
type HostThinking = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

/** One undoable editor change: the config file before it, and the learned stats it moved or dropped. */
interface HistoryEntry {
  label: string;
  user: Record<string, unknown>;
  learn?: { kind: "rename"; from: string; to: string } | { kind: "delete"; name: string; stats: TierStats };
}

/** Carry a tier's learned stats to another name (a rename, or its undo). */
function moveStats(s: LearningState, from: string, to: string): void {
  const stats = s.tiers.get(from);
  if (from === to || !stats) return;
  s.tiers.set(to, stats);
  s.tiers.delete(from);
}

const SKIP_TTL_MS = 10 * 60_000;
const SKIP_MATCH_CHARS = 4000;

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

/** What the router takes from outside. Each one defaults to the real thing; a test passes its own. */
export interface RouterDeps {
  /** Transport to omp's judge models. */
  gateway?: GatewayTransport;
  /** The clock, in milliseconds since the epoch. */
  now?: () => number;
  /** Randomness in [0, 1): decision ids and exploration. */
  random?: () => number;
  /** The user's config file. */
  configFile?: string;
  /** The directory of the decision log and the learned state. */
  stateDir?: string;
  /** The environment the kill switch OMP_AUTOROUTER_DISABLED is read from. */
  env?: NodeJS.ProcessEnv;
}

export class Autorouter {
  cfg: AutorouterConfig = DEFAULT_CONFIG;
  warnings: string[] = [];
  readonly store: Store;
  learning: LearningState = emptyLearning();
  readonly client: SystemOneClient;
  private readonly gateway: GatewayTransport;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly configFile: string;
  private readonly env: NodeJS.ProcessEnv;
  /** Session-scoped kill switch toggled by /router on|off (config.enabled is the persistent one). */
  sessionEnabled = true;
  /** Session override of routing.dryRun (/router dryrun on|off); undefined follows the config. */
  sessionDry: boolean | undefined;
  readonly breaker: CircuitBreaker;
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

  constructor(
    private readonly pi: ExtensionAPI,
    deps: RouterDeps = {},
  ) {
    this.now = deps.now ?? system.now;
    this.random = deps.random ?? system.random;
    this.configFile = deps.configFile ?? configPath();
    this.env = deps.env ?? system.env;
    this.store = new Store(deps.stateDir ?? stateDir());
    this.gateway = deps.gateway ?? new StdioGateway(defaultGatewayCommand());
    this.client = new SystemOneClient({ gateway: this.gateway, now: this.now });
    this.breaker = new CircuitBreaker(() => this.cfg.circuitBreaker, this.now);
    this.reload();
  }

  private newId(): string {
    return `${this.now().toString(36)}-${this.random().toString(36).slice(2, 8)}`;
  }

  /**
   * Start omp's judge gateway ahead of the first prompt, but only once a judge has answered in this
   * process (e.g. after /new): judge-less setups never pay its ~300 MB just for a 401.
   */
  warmEvaluator(): void {
    if (this.active && this.client.judgeAnswered && this.gateway instanceof StdioGateway) this.gateway.warm();
  }

  async shutdown(): Promise<void> {
    // session_shutdown has a 2 s budget: wait up to 1.5 s for scoring already under way.
    if (this.scoring.size)
      await Promise.race([Promise.allSettled([...this.scoring]), new Promise((r) => setTimeout(r, 1500))]);
    this.gateway.close();
  }

  reload(): void {
    const { config, warnings } = loadConfig(this.configFile, this.env);
    this.cfg = config;
    this.warnings = warnings.map(warningText);
    try {
      this.learning = parseLearning(this.store.readJson(LEARNING_FILE));
    } catch (err) {
      this.warnings.push(`learning state unreadable (${errorMessage(err)}); starting fresh`);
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

  private warn(ctx: ExtensionContext | undefined, msg: string): void {
    this.pi.logger?.warn?.(`autorouter: ${msg}`);
    if (ctx?.hasUI) ctx.ui.notify(`autorouter: ${msg}`, "warning");
  }

  private warnOnce(ctx: ExtensionContext | undefined, key: string, msg: string): void {
    if (this.warnedOnce.has(key)) return;
    this.warnedOnce.add(key);
    this.warn(ctx, msg);
  }

  private tier(name: string | null): TierConfig | undefined {
    return name ? this.cfg.tiers.find((t) => t.name === name) : undefined;
  }

  /** 0-based rank of a tier by name (ascending capability); 0 for a name that is not a tier. */
  private rankOf(name: string | null): number {
    return Math.max(
      0,
      this.cfg.tiers.findIndex((t) => t.name === name),
    );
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
  markSkipped(text: string, now = this.now()): void {
    const lines = textLines(text);
    if (!lines.length) return;
    this.skipped.push({ lines, at: now });
    if (this.skipped.length > 64) this.skipped.shift();
  }

  /** True (and consumed) when a dequeued batch contains, as whole consecutive lines, a submission `input` skipped. */
  private consumeSkipped(text: string, now = this.now()): boolean {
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
    // `/router off` and `/router dryrun` are per session: a new session starts from the configuration.
    this.sessionEnabled = true;
    this.sessionDry = undefined;
  }

  async route(
    text: string,
    ctx: ExtensionContext,
    trigger: string,
    images = false,
  ): Promise<DecisionRecord | undefined> {
    if (!this.active) return undefined;
    if (ctx.agent && ctx.agent.kind !== "main") return undefined;
    this.syncSession(ctx);
    const epoch = this.epoch;
    if (this.skipReason(text)) return undefined;
    if (this.consumeSkipped(text)) return undefined;
    const now = this.now();
    if (this.seen(text, now)) return undefined;

    this.detectOverride(ctx);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, renderChip({ kind: "classifying" }, ctx.ui.theme));
    // Prompt estimate (~4 chars/token) on top of what the session already holds.
    const contextTokens = Math.ceil(text.length / 4) + (ctx.getContextUsage()?.tokens ?? 0);
    const needs: SwitchNeeds = { contextTokens, images, currentKey: modelKey(ctx.models.current()) || undefined };
    const blocked = this.breaker.blocked();
    const dry = this.dry;

    const stateChars = this.stateChars();
    let branch: unknown[];
    try {
      branch = ctx.sessionManager.getBranch();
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
    let reason: DecisionReason;
    let selected: string | null = null;
    const started = this.now();
    try {
      classification = await this.client.classify(state, this.cfg);
      this.lastClassifierError = undefined;
      const sel = select(classification, this.cfg, params, this.random);
      selected = sel.tier;
      reason = sel.reason;
    } catch (err) {
      const msg = err instanceof ClassifierError ? `${err.code}: ${err.message}` : errorMessage(err);
      this.lastClassifierError = msg;
      this.warnOnce(
        ctx,
        `classifier:${err instanceof ClassifierError ? err.code : "other"}`,
        `classifier unavailable (${msg})`,
      );
      reason = `unavailable:${err instanceof ClassifierError ? err.code : "error"}`;
      if (this.cfg.routing.onUnavailable === "default") selected = this.cfg.routing.defaultTier;
    }

    // The session changed while the judge was thinking (/new, resume): this answer belongs to a session
    // that is gone, and applying it would switch the new session's model and plant a stale decision.
    if (this.epoch !== epoch || safeSessionId(ctx) !== this.sessionId) return undefined;

    const tier = this.tier(selected);
    let action: "switch" | "keep" = "keep";
    let target: HostModel | undefined;
    let via: string | null = null;
    let tried: string[] | undefined;
    let thinking: ThinkingLevel | undefined;
    let wouldSwitch: boolean | undefined;
    if (tier) {
      const res = resolveTier(tier, this.cfg, ctx.models, { index: this.cfg.tiers.indexOf(tier), needs, blocked });
      target = res.model;
      via = res.via;
      tried = res.tried.map(formatCandidate);
      if (target) thinking = tierThinking(tier, target, this.cfg);
      if (!target) {
        const candidates = tried.join(", ");
        this.warnOnce(
          ctx,
          `unresolved:${tier.name}:${candidates}`,
          `tier "${tier.name}" [${candidates}] has no available model that fits this turn; keeping current model`,
        );
        reason = `unresolved:${candidates}`;
      } else if (dry) {
        // Everything but the switch: what would change, recorded and shown, never applied.
        wouldSwitch =
          modelKey(ctx.models.current()) !== modelKey(target) ||
          (thinking !== undefined && thinking !== "default" && this.pi.getThinkingLevel() !== thinking);
      } else {
        try {
          const switched = await this.apply(target, tier, ctx);
          action = switched ? "switch" : "keep";
          if (!switched && modelKey(ctx.models.current()) !== modelKey(target)) {
            reason = "setModel_refused";
            this.noteFailure(ctx, modelKey(target), "switch refused");
          }
        } catch (err) {
          reason = `setModel_failed:${errorMessage(err)}`;
          this.noteFailure(ctx, modelKey(target), `switch failed: ${errorMessage(err)}`);
          this.warnOnce(
            ctx,
            `setModel:${modelKey(target)}`,
            `could not switch to ${modelKey(target)}: ${errorMessage(err)}`,
          );
        }
      }
    }

    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: this.newId(),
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
      latencyMs: this.now() - started,
      contextTokens,
      rubric: RUBRIC_VERSION,
    };
    this.persist(decision);
    this.lastDecision = decision;
    const current = modelKey(ctx.models.current());
    this.pending =
      !dry && selected && tier && target && current === modelKey(target)
        ? {
            decisionId: decision.id,
            tier: selected,
            modelKey: current,
            penalized: false,
            settled: false,
            fallbackApplied: false,
            failed: false,
            prompt: this.cfg.learning.judgeScoring ? excerpt(redact(text), 2000) : undefined,
          }
        : undefined;
    this.updateStatus(ctx, decision, classification?.cached === true);
    if (this.cfg.routing.notify && ctx.hasUI && action === "switch")
      ctx.ui.notify(`autorouter: ${describe(decision)}`, "info");
    else if (this.cfg.routing.notify && ctx.hasUI && wouldSwitch)
      ctx.ui.notify(
        `autorouter (dry run): would switch → ${decision.targetModelId} ${decision.thinking ?? ""}`.trim(),
        "info",
      );
    return decision;
  }

  /** Switch model and/or thinking (clamped to what the model supports). Returns true when anything changed. */
  private async apply(target: HostModel, tier: TierConfig, ctx: ExtensionContext): Promise<boolean> {
    let changed = false;
    if (modelKey(ctx.models.current()) !== modelKey(target)) {
      const ok = await this.pi.setModel(target);
      if (ok === false) return false;
      changed = true;
    }
    // setModel resets thinking to the model default, so apply the tier level afterwards.
    const thinking = tierThinking(tier, target, this.cfg);
    if (thinking !== "default" && this.pi.getThinkingLevel() !== thinking) {
      this.pi.setThinkingLevel(thinking as HostThinking);
      changed = true;
    }
    return changed;
  }

  private persist(d: DecisionRecord): void {
    if (!this.cfg.logging.decisions) return;
    try {
      this.store.appendJsonl(DECISIONS_FILE, d, this.cfg.logging.maxBytes);
    } catch (err) {
      this.warnOnce(undefined, "store", `cannot write ${this.store.file(DECISIONS_FILE)}: ${errorMessage(err)}`);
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
      rank: this.rankOf(tier),
      tierCount: this.cfg.tiers.length,
      confidence: d.confidence,
      uncertain: parseReason(d.reason).kind === "uncertain",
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
      message = n
        ? outcome("ok", rest[1] ? `circuit for ${rest[1]} closed` : `${n} circuit${n === 1 ? "" : "s"} closed`)
        : outcome("warn", rest[1] ? `no failures on record for ${rest[1]}` : "nothing to reset");
    } else if (rest[0] !== undefined) return [outcome("warn", "usage: /router breaker [reset [provider/model]]")];
    return breakerRows({
      enabled: c.enabled,
      failureThreshold: c.failureThreshold,
      cooldownMs: c.cooldownMs,
      entries: this.breaker.snapshot(),
      message,
    });
  }

  /** `/router explain [id]`: one logged decision in full. The id may be any unique part of it (see /router log). */
  explainView(query?: string): Row[] {
    const recs = this.store.readJsonl(DECISIONS_FILE, parseLogRecord);
    const decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision");
    let d: LoggedDecision | undefined;
    if (!query) d = this.lastDecision ?? decisions.at(-1);
    else {
      const hits = decisions.filter((x) => x.id === query || x.id.includes(query));
      const exact = hits.find((x) => x.id === query);
      if (!exact && hits.length > 1)
        return [outcome("warn", `"${query}" matches ${hits.length} decisions; use more of the id (see /router log)`)];
      d = exact ?? hits[0];
    }
    if (!d)
      return [
        outcome(
          "warn",
          query ? `no decision matches "${query}" (see /router log)` : "no routing decision to explain yet",
        ),
      ];
    const tiers = this.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    let learned: ExplainView["learned"];
    if (d.classified && d.confidence !== null) {
      const sel = select({ choice: d.classified, confidence: d.confidence, probabilities: d.probabilities }, this.cfg, {
        bias: d.bias,
        gates: d.gates,
      });
      learned = { choice: sel.adjustedChoice, confidence: sel.adjustedConfidence, gate: sel.gate };
    }
    const id = d.id;
    return explainRows({
      id,
      ts: d.ts,
      trigger: d.trigger,
      dry: d.dryRun === true,
      tiers,
      classification:
        d.classified && d.confidence !== null
          ? {
              judge: d.evaluatorModel,
              latencyMs: d.latencyMs,
              choice: d.classified,
              confidence: d.confidence,
              probabilities: d.probabilities,
            }
          : undefined,
      bias: d.bias,
      gates: d.gates,
      learned,
      policy: {
        minConfidence: this.cfg.routing.minConfidence,
        onUncertain: this.cfg.routing.onUncertain,
        onUnavailable: this.cfg.routing.onUnavailable,
        defaultTier: this.cfg.routing.defaultTier,
      },
      reason: d.reason,
      selectedTier: d.selectedTier,
      resolution: {
        tried: d.tried,
        via: d.targetSpec,
        target: d.targetModelId,
        thinking: d.thinking,
        action: d.action,
        wouldSwitch: d.wouldSwitch,
        circuit: d.circuit,
        contextTokens: d.contextTokens,
      },
      outcomes: recs
        .filter((r): r is OutcomeRecord => r.kind === "outcome" && r.id === id)
        .map((o) => ({ source: o.source, reward: o.reward, note: o.note })),
      excerpt: d.excerpt,
    });
  }

  async judgesView(): Promise<Row[]> {
    let judges: Array<{ id: string; api?: string }> | undefined;
    let listError: string | undefined;
    try {
      judges = await this.client.listJudges();
    } catch (err) {
      listError = errorMessage(err);
    }
    const e = this.cfg.evaluator.omp;
    return judgesRows({
      judges,
      listError,
      selectors: e.model,
      answeredBy: this.lastDecision?.evaluatorModel ?? undefined,
      lastError: this.lastClassifierError,
      timeoutMs: e.timeoutMs,
    });
  }

  // ── learning signals ─────────────────────────────────────────────────────

  /** Log an outcome for a decision (`id`) and learn from it. */
  reward(outcome: Pick<OutcomeRecord, "id" | "tier" | "reward" | "source" | "note">): OutcomeRecord {
    const o: OutcomeRecord = { v: 1, kind: "outcome", ts: this.now(), ...outcome };
    try {
      this.store.appendJsonl(DECISIONS_FILE, o, this.cfg.logging.maxBytes);
    } catch (err) {
      this.warnOnce(undefined, "store", `cannot write outcomes: ${errorMessage(err)}`);
    }
    if (this.cfg.learning.enabled) this.mutateLearning((s) => applyReward(s, this.cfg, o));
    return o;
  }

  /**
   * Change the learning state and save it. `fn` is applied to the state as it is on disk now, under
   * the store's lock, not to this process's copy: several omp processes share the file, and writing a
   * copy loaded minutes ago would erase what the others learned since.
   */
  private mutateLearning(fn: (s: LearningState) => LearningState | void): void {
    try {
      this.learning = this.store.update(
        LEARNING_FILE,
        (raw) => {
          const s = parseLearning(raw);
          return fn(s) ?? s;
        },
        serializeLearning,
      );
    } catch (err) {
      // Not persisted (read-only or full disk): still learn for the rest of this process.
      this.learning = fn(this.learning) ?? this.learning;
      this.warnOnce(undefined, "store-learning", `cannot write learning state: ${errorMessage(err)}`);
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
        this.reward({
          id: p.decisionId,
          tier: p.tier,
          reward: -this.cfg.learning.overrideNegativeWeight,
          source: "override",
          note: `${p.modelKey}→${now}`,
        });
    }
  }

  /** A model the router chose failed: count it against its circuit. Notifies each time the circuit opens. */
  private noteFailure(ctx: ExtensionContext | undefined, key: string, why: string): void {
    if (!this.breaker.failure(key, why)) return;
    this.warn(
      ctx,
      `circuit open for ${key} (${why}); routing avoids it for ${Math.round(this.cfg.circuitBreaker.cooldownMs / 1000)}s`,
    );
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
      this.reward({
        id: p.decisionId,
        tier: p.tier,
        reward: -this.cfg.learning.retryNegativeWeight,
        source: "auto_retry",
      });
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
      this.reward({ id: p.decisionId, tier: p.tier, reward: this.cfg.learning.autoPositiveWeight, source: "turn_ok" });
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
          this.reward({
            id: p.decisionId,
            tier: p.tier,
            reward,
            source: verdict === "adequate" ? "judge_ok" : `judge_${verdict}`,
            note: model,
          });
      })
      .catch((err: unknown) => {
        this.lastClassifierError = `judge scoring: ${errorMessage(err)}`;
      });
  }

  feedback(good: boolean, note?: string): Row[] {
    // Only this session's decisions can be rated: the log also holds other sessions' and other processes'.
    const d =
      this.lastDecision ??
      this.store
        .readJsonl(DECISIONS_FILE, parseLogRecord, 200)
        .filter((r): r is LoggedDecision => r.kind === "decision" && r.sessionId === this.sessionId)
        .pop();
    if (!d) return [outcome("warn", "no routing decision to rate yet")];
    if (d.dryRun)
      return [
        outcome("warn", `last decision (${d.id}) was a dry run: nothing was routed, so there is nothing to rate`),
      ];
    const tier = d.selectedTier ?? d.classified;
    if (!tier) return [outcome("warn", `last decision (${d.id}) had no tier; nothing to learn`)];
    this.reward({ id: d.id, tier, reward: good ? 1 : -1, source: "explicit", note });
    if (this.pending?.decisionId === d.id) this.pending.penalized = !good || this.pending.penalized;
    return feedbackRows({
      good,
      tier,
      rank: this.rankOf(tier),
      count: this.cfg.tiers.length,
      decisionId: d.id,
      learn: this.learnTiers(),
      ...this.learnMeta(),
    });
  }

  private learnMeta(): { enabled: boolean; minSamples: number; lr: number } {
    const l = this.cfg.learning;
    return { enabled: l.enabled, minSamples: l.minSamples, lr: l.lr };
  }

  /** Per-tier learning stats without model resolution. */
  private learnTiers(): TierView[] {
    return this.cfg.tiers.map((t, i) => {
      const st = this.learning.tiers.get(t.name);
      return {
        name: t.name,
        rank: i,
        candidates: t.model,
        thinking: t.thinking,
        bias: st?.bias ?? 0,
        gate: st?.gate ?? 0,
        n: st?.n ?? 0,
        positive: st?.positive ?? 0,
        negative: st?.negative ?? 0,
      };
    });
  }

  tierViews(ctx: ExtensionContext): TierView[] {
    const pool = buildPool(ctx.models.list(), this.cfg.models);
    const blocked = this.breaker.blocked();
    return this.learnTiers().map((v, i) => {
      const t = this.cfg.tiers[i];
      const m = resolveTier(t, this.cfg, ctx.models, { index: i, pool, blocked }).model;
      return {
        ...v,
        model: m ? modelKey(m) : undefined,
        thinking: m ? tierThinking(t, m, this.cfg) : t.thinking,
        price: m ? price(m) : undefined,
      };
    });
  }

  // ── subagents ────────────────────────────────────────────────────────────

  subagentModel(
    event: { agent?: string; modelRole?: string },
    ctx?: ExtensionContext,
  ): { model: string; note: string } | undefined {
    const rs = this.cfg.routing.routeSubagents;
    if (!this.active || !rs.enabled || this.dry) return undefined;
    const name = event.agent;
    const role = event.modelRole;
    const raw =
      (name && Object.hasOwn(rs.byAgentName, name) ? rs.byAgentName[name] : undefined) ??
      (role && Object.hasOwn(rs.byRole, role) ? rs.byRole[role] : undefined);
    if (!raw) return undefined;
    const tier = this.tier(raw);
    if (tier) {
      // Spawn patterns are post-expansion, so hand the child a concrete provider/id.
      if (!ctx) return undefined;
      const res = resolveTier(tier, this.cfg, ctx.models, {
        index: this.cfg.tiers.indexOf(tier),
        blocked: this.breaker.blocked(),
      });
      if (!res.model) {
        this.warnOnce(
          ctx,
          `sub:${tier.name}`,
          `subagent tier "${tier.name}" matched no available model; leaving spawn unchanged`,
        );
        return undefined;
      }
      return {
        model: modelKey(res.model),
        note: `autorouter: tier ${tier.name} (${res.via}) → ${modelKey(res.model)}`,
      };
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

  modelsView(ctx: ExtensionContext): Row[] {
    const all = ctx.models.list();
    const pool = buildPool(all, this.cfg.models);
    const tiers = this.tierViews(ctx);
    const assigned = new Map<string, Array<{ name: string; rank: number }>>();
    for (const t of tiers)
      if (t.model) assigned.set(t.model, [...(assigned.get(t.model) ?? []), { name: t.name, rank: t.rank }]);
    return modelsRows({
      pool: pool.map((m) => ({
        key: modelKey(m),
        price: price(m),
        contextWindow: m.contextWindow,
        efforts: m.thinking?.efforts?.join("/") ?? (m.reasoning ? "reasoning" : "-"),
        tiers: assigned.get(modelKey(m)) ?? [],
      })),
      totalAvailable: all.length,
      filters: this.cfg.models,
      tiers,
    });
  }

  /** Persist one edit to the user config file and reload. A saved change carries the warnings about the edited section. */
  applyChange(change: ConfigChange): ChangeResult {
    const file = this.configFile;
    const user = readUserConfig(file);
    const snapshot: HistoryEntry | undefined = this.history && {
      label: describeChange(
        change,
        this.cfg.tiers.map((t) => t.name),
      ),
      user: structuredClone(user),
    };
    let scope: string;
    const baseline = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user)).warnings;
    // `tiers.0.thinking` with no tiers in the file edits the effective tiers, not a list made of that one field.
    if (
      (change.kind === "set" || change.kind === "unset") &&
      /^tiers(\.|$)/.test(change.path) &&
      user.tiers === undefined
    )
      user.tiers = structuredClone(this.cfg.tiers);
    if (change.kind === "set") {
      setPath(user, change.path, change.value);
      scope = change.path;
    } else if (change.kind === "unset") {
      unsetPath(user, change.path);
      scope = change.path;
    } else if (change.kind !== "tier") {
      const tiers = structuredClone(this.cfg.tiers);
      const stopped = this.tierStructure(change, tiers, user, snapshot);
      if (stopped) return stopped;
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
    // A change that would make the router throw away a section, a tier or the tier list is refused rather
    // than written: the file would silently stop meaning what it says. What the file already had is not held against it.
    const before = new Set(baseline.map(warningText));
    const fatal = warnings.find((w) => w.fatal && !before.has(warningText(w)));
    if (fatal) return { status: "refused", why: `not saved: ${warningText(fatal)}` };
    writeUserConfig(file, user);
    if (snapshot) this.history?.push(snapshot);
    this.reload();
    const section = scope.split(".")[0];
    return { status: "saved", warnings: warnings.filter((w) => w.path.split(/[.[]/)[0] === section) };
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
    writeUserConfig(this.configFile, snap.user);
    // Only the stats the change itself moved are put back; everything learned since stays.
    const learn = snap.learn;
    if (learn?.kind === "rename") this.mutateLearning((s) => moveStats(s, learn.to, learn.from));
    else if (learn?.kind === "delete") {
      this.mutateLearning((s) => {
        if (!s.tiers.has(learn.name)) s.tiers.set(learn.name, learn.stats);
      });
    }
    this.reload();
    return snap.label;
  }

  /**
   * Add, rename, delete or reorder tiers in `tiers` (a copy of the effective list), repointing what
   * refers to a tier by name: routing.defaultTier, subagent mappings and learned stats. Returns why
   * nothing is to be saved, or undefined when `tiers`/`user` were edited.
   */
  private tierStructure(
    change: Exclude<ConfigChange, { kind: "set" | "unset" | "tier" }>,
    tiers: TierConfig[],
    user: Record<string, unknown>,
    undo?: HistoryEntry,
  ): Exclude<ChangeResult, { status: "saved" }> | undefined {
    const refused = (why: string): ChangeResult & { status: "refused" } => ({ status: "refused", why });
    const names = tiers.map((t) => t.name);
    const retarget = (from: string, to: string): void => {
      if (this.cfg.routing.defaultTier === from) setPath(user, "routing.defaultTier", to);
      const rs = this.cfg.routing.routeSubagents;
      for (const key of ["byRole", "byAgentName"] as const) {
        const map = rs[key];
        if (Object.values(map).includes(from))
          setPath(
            user,
            `routing.routeSubagents.${key}`,
            Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v === from ? to : v])),
          );
      }
    };
    switch (change.kind) {
      case "addTier": {
        const bad = tierNameError(change.name, names);
        if (bad) return refused(bad);
        tiers.push({
          name: change.name,
          model: ["auto"],
          select: defaultSelect(),
          thinking: "medium",
          criteria: `Tier ${change.name}.`,
        });
        return undefined;
      }
      case "renameTier": {
        const old = tiers[change.index]?.name;
        if (old === undefined) return refused("no such tier");
        if (old === change.name) return { status: "unchanged" };
        const bad = tierNameError(change.name, names, change.index);
        if (bad) return refused(bad);
        const to = change.name;
        tiers[change.index].name = to;
        retarget(old, to);
        this.mutateLearning((s) => moveStats(s, old, to));
        if (undo) undo.learn = { kind: "rename", from: old, to };
        return undefined;
      }
      case "deleteTier": {
        if (tiers.length <= 2) return refused("the router needs at least 2 tiers");
        const [gone] = tiers.splice(change.index, 1);
        if (!gone) return refused("no such tier");
        retarget(gone.name, tiers[Math.min(change.index, tiers.length - 1)].name);
        this.mutateLearning((s) => {
          const stats = s.tiers.get(gone.name);
          if (!stats) return;
          if (undo) undo.learn = { kind: "delete", name: gone.name, stats };
          s.tiers.delete(gone.name);
        });
        return undefined;
      }
      case "moveTier": {
        const j = change.index + change.dir;
        if (!tiers[change.index] || !tiers[j]) return { status: "unchanged" };
        [tiers[change.index], tiers[j]] = [tiers[j], tiers[change.index]];
        return undefined;
      }
    }
  }

  /** The interactive model/settings editor (TUI only). Returns the number of saved edits. */
  async configure(
    ctx: ExtensionContext,
    loadView: () => Promise<ViewModule | undefined> = () => import("./configview.tsx"),
  ): Promise<number> {
    const host: ConfigUiHost = {
      cfg: () => this.cfg,
      catalog: () => ctx.models.list(),
      facade: () => ctx.models,
      currentKey: () => modelKey(ctx.models.current()),
      judges: () => this.client.listJudges(),
      judgeStatus: () => ({
        answeredBy: this.lastDecision?.evaluatorModel ?? undefined,
        error: this.lastClassifierError,
      }),
      apply: (c) => this.applyChange(c),
      undo: () => this.undoChange(),
      undoDepth: () => this.undoDepth(),
    };
    let changes = 0;
    let failure: unknown;
    this.beginHistory();
    try {
      // The JSX runtime only exists inside the omp host; without it the panel still works, keys only.
      const fallback = (what: string, err: unknown): undefined => {
        this.pi.logger?.warn?.(
          `autorouter: the editor's node view ${what} (${errorMessage(err)}); using the keys-only panel`,
        );
        return undefined;
      };
      const nodes = await loadView().catch((err: unknown) => fallback("did not load", err));
      await ctx.ui.custom<undefined>(
        (tui, theme, _kb, done) => {
          const make = (requestRender: () => void): GuardedView => {
            const view: ConfigUi = new ConfigUi(host, theme, {
              size: () => tui.size(),
              requestRender: requestRender,
              close: () => {
                changes = view.changes;
                done(undefined);
              },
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
            } catch (err) {
              fallback("did not mount", err);
            }
          }
          const view = make(() => tui.requestRender());
          return { render: (w: number) => view.render(w), handleInput: (d: string) => view.handleInput(d) };
        },
        { overlay: true, mouse: "click" },
      );
      if (failure !== undefined)
        throw new Error(
          `the editor closed after an error: ${errorMessage(failure)}${changes ? ` (${changes} earlier change${changes === 1 ? " is" : "s are"} saved)` : ""}`,
        );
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
        return n ? `autorouter: ${n} setting${n === 1 ? "" : "s"} saved to ${this.configFile}` : "";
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
        if (sub === "on" && !this.cfg.enabled)
          return "routing is disabled in config (enabled: false); use `/router config set enabled true`";
        this.updateStatus(ctx);
        return `routing ${sub} for this session`;
      }
      case "reload":
        this.reload();
        this.updateStatus(ctx);
        return reloadRows(this.configFile, this.warnings);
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
        if (verdict !== "good" && verdict !== "bad")
          return [outcome("warn", "usage: /router feedback good|bad [note]")];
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
      evaluator: {
        selectors: e.model,
        timeoutMs: e.timeoutMs,
        answeredBy: d?.evaluatorModel ?? undefined,
        error: this.lastClassifierError,
      },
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
      learning: {
        enabled: this.cfg.learning.enabled,
        minSamples: this.cfg.learning.minSamples,
        judgeScoring: this.cfg.learning.judgeScoring,
      },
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
      paths: { config: this.configFile, state: this.store.dir },
      warnings: this.warnings,
    };
  }

  configCommand(rest: string[]): Row[] {
    const [op = "show", p, ...v] = rest;
    const file = this.configFile;
    const usage = (t: string): Row[] => [outcome("warn", `usage: /router config ${t}`)];
    if (op === "show") return [kv("file", seg(file, "dim")), BLANK, ...jsonRows(p ? getPath(this.cfg, p) : this.cfg)];
    if (op === "path") return [kv("file", seg(file, "dim"))];
    if (op !== "set" && op !== "unset") return usage("show [path] | set <path> <value> | unset <path> | path");
    if (!p) return usage(op === "set" ? "set <dotted.path> <json|value>" : "unset <dotted.path>");
    if (op === "set") {
      if (!v.length) return usage("set <dotted.path> <json|value>");
      const result = this.applyChange({ kind: "set", path: p, value: parseCliValue(v.join(" ")) });
      return configChangeRows({ op, path: p, value: getPath(this.cfg, p), file, result });
    }
    if (getPath(readUserConfig(file), p) === undefined) return [outcome("warn", `${p} is not set in ${file}`)];
    return configChangeRows({ op, path: p, file, result: this.applyChange({ kind: "unset", path: p }) });
  }

  async testCommand(prompt: string, ctx: ExtensionContext): Promise<Row[]> {
    if (!prompt) return [outcome("warn", "usage: /router test <prompt>   (classifies without switching)")];
    const state = buildState({ prompt, branch: [], historyMessages: 0, stateChars: this.stateChars() });
    const tiers = this.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    try {
      const c = await this.client.classify(state, this.cfg, { noCache: true });
      const sel = select(c, this.cfg, tierParams(this.learning, this.cfg));
      const tier = this.tier(sel.tier);
      const res = tier ? resolveTier(tier, this.cfg, ctx.models, { index: this.cfg.tiers.indexOf(tier) }) : undefined;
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
          thinking: tier && res?.model ? tierThinking(tier, res.model, this.cfg) : undefined,
        },
      });
    } catch (err) {
      return testRows({
        prompt,
        tiers,
        error: `${err instanceof ClassifierError ? `${err.code}: ` : ""}${errorMessage(err)}`,
      });
    }
  }

  logView(n: number): Row[] {
    const recs = this.store.readJsonl(DECISIONS_FILE, parseLogRecord, Math.max(1, n) * 3);
    const decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision").slice(-n);
    const outcomes = rewardsById(recs.filter((r): r is OutcomeRecord => r.kind === "outcome"));
    const entries: LogEntry[] = decisions.map((d) => ({
      ts: d.ts,
      id: d.id,
      tier: d.selectedTier,
      tierRank: this.rankOf(d.selectedTier),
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
      const outcomes = this.store
        .readJsonl(DECISIONS_FILE, parseLogRecord)
        .filter((r): r is OutcomeRecord => r.kind === "outcome");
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
    const recs = this.store.readJsonl(DECISIONS_FILE, parseLogRecord);
    let decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision");
    if (limit) decisions = decisions.slice(-limit);
    const outcomes = recs.filter((r): r is OutcomeRecord => r.kind === "outcome");
    const tiers = this.cfg.tiers.map((t) => t.name);
    const classify = (s: SystemOneState) => this.client.classify(s, this.cfg);

    const sections = [`# autorouter backtest ${new Date(this.now()).toISOString()}`, ""];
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
      const items = this.store.readJsonl(CORPUS_FILE, parseCorpusItem);
      corpusItems = items.length;
      corpusReport = await corpusBacktest(items, this.cfg, classify);
      sections.push(
        renderLive(`Corpus (${this.store.file(CORPUS_FILE)})`, corpusReport, tiers, corpusReport.labeled),
        "",
      );
    }
    const reportFile = this.store.writeText(
      `backtest-${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}.md`,
      sections.join("\n"),
    );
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

/** The turn's last assistant message stopped with an error (not a user abort, not a length cut-off). */
function endedInError(messages: readonly unknown[] | undefined): boolean {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (isRecord(m) && m.role === "assistant") return m.stopReason === "error";
  }
  return false;
}

/** The `:level` suffixes omp may append to a model name. */
const THINKING_SUFFIXES = THINKING_LEVELS.filter((l) => l !== "default").map((l) => `:${l}`);

/** `from` as omp names a model ("provider/id" or a bare id, optionally `:thinking`) is the router's "provider/id" key. */
function sameModelRef(from: string, key: string): boolean {
  const named = from.trim().toLowerCase();
  const suffix = THINKING_SUFFIXES.find((s) => named.endsWith(s));
  const f = suffix ? named.slice(0, -suffix.length) : named;
  const k = key.toLowerCase();
  return f === k || f === k.slice(k.indexOf("/") + 1);
}

/** Text of the last assistant message in an agent_end `messages` array. */
function lastAssistantText(messages: readonly unknown[] | undefined): string {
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
function describeChange(c: ConfigChange, tierNames: readonly string[]): string {
  switch (c.kind) {
    case "set":
      return `${c.path} = ${JSON.stringify(c.value)}`;
    case "unset":
      return `reset ${c.path}`;
    case "tier":
      return `${tierNames[c.index] ?? "tier"}: ${Object.entries(c.patch)
        .flatMap(([k, v]) => (k === "select" && v && typeof v === "object" ? Object.keys(v) : [k]))
        .join(", ")}`;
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
  const [preset, left, right, options, hookFooter] = [
    "preset",
    "leftSegments",
    "rightSegments",
    "segmentOptions",
    "showHookStatus",
  ].map((k) => lookup(`statusLine.${k}`));
  if (!scope || !preset || !left || !right || !options || !hookFooter) return;
  const weave = wovenLayout(String(preset.get(scope)), presets, {
    leftSegments: (left.get(scope) as string[] | undefined) ?? [],
    rightSegments: (right.get(scope) as string[] | undefined) ?? [],
    segmentOptions: (options.get(scope) as Record<string, Record<string, unknown>> | undefined) ?? {},
  });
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
    pi.logger?.warn?.(`autorouter: status line not woven: ${errorMessage(err)}`);
  }
  registerAutorouter(pi);
}

/**
 * A handler omp can call without risk: a failure, thrown or rejected, is logged under the event's name
 * and the handler answers `undefined` (no opinion) instead of throwing into omp's event loop.
 */
function guarded<A extends unknown[], R>(
  pi: ExtensionAPI,
  event: string,
  handler: (...args: A) => R | Promise<R>,
): (...args: A) => R | undefined | Promise<R | undefined> {
  const report = (err: unknown): undefined => {
    pi.logger?.error?.(`autorouter ${event}: ${errorMessage(err)}`);
    return undefined;
  };
  return (...args) => {
    try {
      const result = handler(...args);
      return result instanceof Promise ? result.catch(report) : result;
    } catch (err) {
      return report(err);
    }
  };
}

/** Wires the router into the host. `deps` replaces what it would otherwise take from the system (see RouterDeps). */
export function registerAutorouter(pi: ExtensionAPI, deps: RouterDeps = {}): void {
  let router: Autorouter | undefined;
  const get = (): Autorouter => {
    router ??= new Autorouter(pi, deps);
    return router;
  };

  pi.setLabel?.("Autorouter");

  pi.registerMessageRenderer?.(
    REPORT_TYPE,
    (message: { details?: { rows?: Row[] } }, _opts: unknown, theme: ChipTheme) => {
      const rows = storedRows(message.details?.rows);
      if (!rows) return undefined;
      // One leading space; the rows themselves never exceed the remaining width.
      return { render: (width: number) => renderRows(rows, theme, Math.max(1, width - 1)).map((r) => ` ${r}`) };
    },
  );

  pi.on(
    "session_start",
    guarded(pi, "session_start", (_event, ctx) => {
      const r = get();
      if (ctx.agent?.kind !== "main") return;
      r.syncSession(ctx);
      r.updateStatus(ctx);
      r.warmEvaluator();
      if (r.warnings.length && ctx.hasUI)
        ctx.ui.notify(`autorouter config warnings:\n- ${r.warnings.join("\n- ")}`, "warning");
    }),
  );

  pi.on(
    "input",
    guarded(pi, "input", async (event, ctx) => {
      const r = get();
      if (ctx.agent?.kind !== "main") return undefined;
      r.syncSession(ctx);
      if (!r.cfg.routing.routeWhileStreaming && !ctx.isIdle()) {
        r.markSkipped(event.text ?? "");
        return undefined;
      }
      await r.route(event.text ?? "", ctx, `input:${event.source ?? "?"}`, (event.images?.length ?? 0) > 0);
      return undefined;
    }),
  );

  // Print/ACP prompts bypass `input`; this catches them (dedupe skips prompts `input` already routed).
  pi.on(
    "before_agent_start",
    guarded(pi, "before_agent_start", async (event, ctx) => {
      if (event.reason === "revive") return undefined;
      await get().route(event.prompt ?? "", ctx, "before_agent_start", (event.images?.length ?? 0) > 0);
      return undefined;
    }),
  );

  pi.on(
    "before_subagent_spawn",
    guarded(pi, "before_subagent_spawn", (event, ctx) => get().subagentModel(event, ctx)),
  );

  pi.on(
    "auto_retry_start",
    guarded(pi, "auto_retry_start", (_event, ctx) => {
      if (ctx.agent?.kind === "main") get().onRetry(modelKey(ctx.models.current()), ctx);
    }),
  );
  pi.on(
    "retry_fallback_applied",
    guarded(pi, "retry_fallback_applied", (event, ctx) => {
      if (ctx.agent?.kind === "main") get().onFallback(ctx, event);
    }),
  );
  pi.on(
    "agent_end",
    guarded(pi, "agent_end", (event, ctx) => {
      if (ctx.agent?.kind === "main") get().onAgentEnd(event.messages, modelKey(ctx.models.current()), ctx);
    }),
  );
  pi.on(
    "session_shutdown",
    guarded(pi, "session_shutdown", async () => {
      await router?.shutdown();
    }),
  );

  pi.registerCommand("router", {
    description: "Auto model router: status, config, test, feedback, learning, backtest",
    handler: async (args, ctx) => {
      let result: Row[] | string;
      try {
        result = await get().command(args ?? "", ctx);
      } catch (err) {
        result = `autorouter error: ${errorMessage(err)}`;
      }
      try {
        if (typeof result === "string") {
          if (result) ctx.ui.notify(result, "info");
          return;
        }
        // Plain text is the fallback for hosts without the renderer; the TUI draws the rows with colors.
        pi.sendMessage({
          customType: REPORT_TYPE,
          content: `\`\`\`\n${plainRows(result)}\n\`\`\``,
          details: { rows: result },
          display: true,
          excludeFromContext: true,
        });
      } catch (err) {
        pi.logger?.error?.(`autorouter /router: ${errorMessage(err)}`);
      }
    },
  });
}
