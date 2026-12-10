// The router itself: classify each prompt with an omp judge model, switch the session's model and
// thinking level to the tier it belongs to, and learn from what follows the switch (src/domain/turn.ts).
// One instance serves an omp process; what it needs of omp is in port.ts, and extension.ts wires it in.

import { CircuitBreaker } from "../domain/breaker.ts";
import type { DecisionReason } from "../domain/codes.ts";
import { formatCandidate, parseReason } from "../domain/codes.ts";
import type { AutorouterConfig, TierConfig } from "../domain/config.ts";
import { DEFAULT_CONFIG, RUBRIC_VERSION, warningText } from "../domain/config.ts";
import { ClassifierError, SystemOneClient } from "../domain/evaluator.ts";
import type { LearningState } from "../domain/learning.ts";
import { applyReward, emptyLearning, parseLearning, serializeLearning, tierParams } from "../domain/learning.ts";
import type { CatalogModel, SwitchNeeds } from "../domain/models.ts";
import { modelKey, resolveTier, tierThinking } from "../domain/models.ts";
import { select } from "../domain/policy.ts";
import { parseLogRecord } from "../domain/records.ts";
import type { BranchEntryLike } from "../domain/state.ts";
import { buildState, contentText } from "../domain/state.ts";
import { errorMessage, excerpt, hash64, isRecord, normalizeForHash, redact } from "../domain/textutil.ts";
import type { GatewayTransport } from "../domain/transport.ts";
import type { Turn, TurnEvent } from "../domain/turn.ts";
import { startTurn, turnStep } from "../domain/turn.ts";
import type { Classification, DecisionRecord, LoggedDecision, OutcomeRecord, ThinkingLevel } from "../domain/types.ts";
import { configPath, loadConfig, stateDir } from "../infra/configfile.ts";
import { StdioGateway, gatewayCommand } from "../infra/gateway.ts";
import { DECISIONS_FILE, LEARNING_FILE, Store } from "../infra/store.ts";
import { system } from "../infra/system.ts";
import type { ChipState } from "../view/statusbar.ts";
import { renderChip } from "../view/statusbar.ts";
import { ConfigEditor } from "./configedit.ts";
import type { HostModel, HostThinking, RouterContext, RouterHost } from "./port.ts";

const STATUS_KEY = "autorouter";
const ENTRY_TYPE = "omp-autorouter.decision";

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

export class Autorouter<M extends CatalogModel = HostModel> {
  cfg: AutorouterConfig = DEFAULT_CONFIG;
  warnings: string[] = [];
  readonly store: Store;
  learning: LearningState = emptyLearning();
  readonly client: SystemOneClient;
  private readonly gateway: GatewayTransport;
  /** The clock (milliseconds since the epoch). */
  readonly now: () => number;
  private readonly random: () => number;
  readonly configFile: string;
  private readonly env: NodeJS.ProcessEnv;
  /** Why OMP_AUTOROUTER_GATEWAY was not used, when it was set and could not be. */
  private readonly gatewayProblem: string | undefined;
  /** Session-scoped kill switch toggled by /router on|off (config.enabled is the persistent one). */
  sessionEnabled = true;
  /** Session override of routing.dryRun (/router dryrun on|off); undefined follows the config. */
  sessionDry: boolean | undefined;
  readonly breaker: CircuitBreaker;
  /** Edits to the user's config file (`/router config set`, the `/router models` editor) and their undo. */
  readonly config: ConfigEditor;
  private readonly recent = new Map<string, number>();
  private readonly warnedOnce = new Set<string>();
  private pending: Turn | undefined;
  /** This session's latest decision. */
  lastDecision: DecisionRecord | undefined;
  /** Why the judge last failed to classify or to score; cleared by the next classification that works. */
  lastClassifierError: string | undefined;
  private sessionId = "";
  /** Bumped when the session changes; a classification that finishes in another epoch is dropped. */
  private epoch = 0;
  /** Submissions `input` skipped, as lines; consumed by the matching before_agent_start. */
  private skipped: Array<{ lines: string[]; at: number }> = [];
  /** In-flight judge scoring jobs; drained (briefly) at shutdown so short-lived `omp -p` runs still record them. */
  private readonly scoring = new Set<Promise<void>>();

  constructor(
    readonly pi: RouterHost<M>,
    deps: RouterDeps = {},
  ) {
    this.now = deps.now ?? system.now;
    this.random = deps.random ?? system.random;
    this.env = deps.env ?? system.env;
    this.configFile = deps.configFile ?? configPath(this.env);
    this.store = new Store(deps.stateDir ?? stateDir(this.env));
    const gateway = gatewayCommand(this.env);
    this.gatewayProblem = deps.gateway ? undefined : gateway.problem;
    this.gateway = deps.gateway ?? new StdioGateway(gateway.command);
    this.client = new SystemOneClient({ gateway: this.gateway, now: this.now });
    this.breaker = new CircuitBreaker(() => this.cfg.circuitBreaker, this.now);
    this.config = new ConfigEditor({
      configFile: this.configFile,
      cfg: () => this.cfg,
      reload: () => this.reload(),
      mutateLearning: (fn) => this.mutateLearning(fn),
    });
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
    if (this.gatewayProblem) this.warnings.push(this.gatewayProblem);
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

  private warn(ctx: RouterContext<M> | undefined, msg: string): void {
    this.pi.logger.warn(`autorouter: ${msg}`);
    if (ctx?.hasUI) ctx.ui.notify(`autorouter: ${msg}`, "warning");
  }

  private warnOnce(ctx: RouterContext<M> | undefined, key: string, msg: string): void {
    if (this.warnedOnce.has(key)) return;
    this.warnedOnce.add(key);
    this.warn(ctx, msg);
  }

  tier(name: string | null): TierConfig | undefined {
    return name ? this.cfg.tiers.find((t) => t.name === name) : undefined;
  }

  /** 0-based rank of a tier by name (ascending capability); 0 for a name that is not a tier. */
  rankOf(name: string | null): number {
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
  syncSession(ctx: RouterContext<M>): void {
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
    ctx: RouterContext<M>,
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

    this.turnEvent({ type: "next_prompt", currentModel: modelKey(ctx.models.current()) }, ctx);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, renderChip({ kind: "classifying" }, ctx.ui.theme));
    // Prompt estimate (~4 chars/token) on top of what the session already holds.
    const contextTokens = Math.ceil(text.length / 4) + (ctx.getContextUsage()?.tokens ?? 0);
    const needs: SwitchNeeds = { contextTokens, images, currentKey: modelKey(ctx.models.current()) || undefined };
    const blocked = this.breaker.blocked();
    const dry = this.dry;

    const stateChars = this.stateChars();
    let branch: readonly BranchEntryLike[];
    try {
      branch = ctx.sessionManager.getBranch();
    } catch {
      branch = [];
    }
    const state = buildState({
      prompt: text,
      branch,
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
    let target: M | undefined;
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
        ? startTurn({
            decisionId: decision.id,
            tier: selected,
            modelKey: current,
            prompt: this.cfg.learning.judgeScoring ? excerpt(redact(text), 2000) : undefined,
          })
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
  private async apply(target: M, tier: TierConfig, ctx: RouterContext<M>): Promise<boolean> {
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
  updateStatus(ctx: RouterContext<M>, d?: DecisionRecord, cached = false): void {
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

  stateChars(): number {
    return this.cfg.evaluator.omp.stateChars;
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
  mutateLearning(fn: (s: LearningState) => LearningState | void): void {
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

  /**
   * Tell the pending turn what happened and carry out what follows from it. The rules (what is charged,
   * to whom, how often) are the state machine in src/domain/turn.ts; this only applies its effects.
   */
  private turnEvent(event: TurnEvent, ctx?: RouterContext<M>, messages?: readonly unknown[]): void {
    if (!this.pending) return;
    const { turn, effects } = turnStep(this.pending, event, this.cfg.learning);
    this.pending = turn;
    for (const e of effects) {
      switch (e.type) {
        case "reward":
          this.reward({ id: turn.decisionId, tier: turn.tier, reward: e.reward, source: e.source, note: e.note });
          break;
        case "failure":
          this.noteFailure(ctx, turn.modelKey, e.why);
          break;
        case "success":
          this.breaker.success(turn.modelKey);
          break;
        case "score":
          if (this.active) {
            const job = this.judgeTurn(turn, messages).finally(() => this.scoring.delete(job));
            this.scoring.add(job);
          }
      }
    }
  }

  /** A model the router chose failed: count it against its circuit. Notifies each time the circuit opens. */
  private noteFailure(ctx: RouterContext<M> | undefined, key: string, why: string): void {
    if (!this.breaker.failure(key, why)) return;
    this.warn(
      ctx,
      `circuit open for ${key} (${why}); routing avoids it for ${Math.round(this.cfg.circuitBreaker.cooldownMs / 1000)}s`,
    );
  }

  /** Provider auto-retry; `currentKey` is the model the session is on. */
  onRetry(currentKey?: string, ctx?: RouterContext<M>): void {
    this.turnEvent({ type: "retry", currentModel: currentKey }, ctx);
  }

  /** omp switched to a fallback model after errors; `event.from` names the model that failed. */
  onFallback(ctx?: RouterContext<M>, event?: { from?: unknown }): void {
    this.turnEvent({ type: "fallback", from: typeof event?.from === "string" ? event.from : undefined }, ctx);
  }

  onAgentEnd(messages?: readonly unknown[], currentKey?: string, ctx?: RouterContext<M>): void {
    this.turnEvent({ type: "end", inError: endedInError(messages), currentModel: currentKey }, ctx, messages);
  }

  /** Fire-and-forget: scoring must never delay or break the turn. Resolves when the reward is recorded. */
  judgeTurn(p: Turn, messages: readonly unknown[] | undefined): Promise<void> {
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

  /**
   * `/router good|bad`: rate this session's latest decision. Answers what was rated, or why nothing was.
   */
  rate(good: boolean, note?: string): { decisionId: string; tier: string } | { refused: string } {
    // Only this session's decisions can be rated: the log also holds other sessions' and other processes'.
    const d =
      this.lastDecision ??
      this.store
        .readJsonl(DECISIONS_FILE, parseLogRecord, 200)
        .filter((r): r is LoggedDecision => r.kind === "decision" && r.sessionId === this.sessionId)
        .pop();
    if (!d) return { refused: "no routing decision to rate yet" };
    if (d.dryRun)
      return { refused: `last decision (${d.id}) was a dry run: nothing was routed, so there is nothing to rate` };
    const tier = d.selectedTier ?? d.classified;
    if (!tier) return { refused: `last decision (${d.id}) had no tier; nothing to learn` };
    this.reward({ id: d.id, tier, reward: good ? 1 : -1, source: "explicit", note });
    this.turnEvent({ type: "feedback", decisionId: d.id, good });
    return { decisionId: d.id, tier };
  }

  // ── subagents ────────────────────────────────────────────────────────────

  subagentModel(
    event: { agent?: string; modelRole?: string },
    ctx?: RouterContext<M>,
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
}

/** The turn's last assistant message stopped with an error (not a user abort, not a length cut-off). */
function endedInError(messages: readonly unknown[] | undefined): boolean {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i];
    if (isRecord(m) && m.role === "assistant") return m.stopReason === "error";
  }
  return false;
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

function safeSessionId(ctx: Pick<RouterContext<CatalogModel>, "sessionManager">): string {
  try {
    return ctx.sessionManager.getSessionId() ?? "";
  } catch {
    return "";
  }
}

function describe(d: DecisionRecord): string {
  const conf = d.confidence !== null ? ` ${d.confidence.toFixed(2)}` : "";
  const target = d.action === "switch" ? `→${d.targetModelId}` : "=keep";
  return `${d.classified ?? "?"}${conf} ${d.selectedTier ?? "-"}${target} ${d.latencyMs}ms`;
}
