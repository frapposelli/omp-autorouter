// `/router …`: the subcommands and the reports of the autorouter.

import type { ExtensionRender } from "@oh-my-pi/pi-coding-agent";
import type { CorpusReport, LiveReport } from "../domain/backtest.ts";
import { corpusBacktest, liveBacktest, offlineBacktest, rewardsById } from "../domain/backtest.ts";
import { getPath, parseCliValue, type TierConfig } from "../domain/config.ts";
import { ClassifierError } from "../domain/evaluator.ts";
import { emptyLearning, replayOutcomes, tierParams } from "../domain/learning.ts";
import type { CatalogModel } from "../domain/models.ts";
import { buildPool, modelKey, price, resolveTier, tierThinking } from "../domain/models.ts";
import { select } from "../domain/policy.ts";
import { parseCorpusItem, parseLogRecord } from "../domain/records.ts";
import { buildState } from "../domain/state.ts";
import { errorMessage } from "../domain/textutil.ts";
import type { LoggedDecision, OutcomeRecord, SystemOneState } from "../domain/types.ts";
import { readUserConfig } from "../infra/configfile.ts";
import { CORPUS_FILE, DECISIONS_FILE } from "../infra/store.ts";
import { renderLive, renderOffline } from "../view/backtestmd.ts";
import type { ConfigUiHost, GuardedView } from "../view/configui.ts";
import { ConfigUi, guardView } from "../view/configui.ts";
import type { Row } from "../view/report.ts";
import { BLANK, jsonRows, kv, outcome, seg } from "../view/report.ts";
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
import type { StatusView } from "../view/statusview.ts";
import { statusRows } from "../view/statusview.ts";
import type { HostModel, RouterContext } from "./port.ts";
import type { Autorouter } from "./router.ts";

/** What configview.tsx provides: the editor mounted as a node that also receives mouse reports and pastes. */
interface ViewModule {
  configNode(make: (requestRender: () => void) => GuardedView): ExtensionRender;
}

/**
 * The `/router` command: its subcommands, and the reports they answer with. Everything here reads the
 * router's state and changes it only through the router's own methods.
 */
export class RouterCommands<M extends CatalogModel = HostModel> {
  constructor(private readonly router: Autorouter<M>) {}

  breakerView(rest: string[]): Row[] {
    const c = this.router.cfg.circuitBreaker;
    let message: Row | undefined;
    if (rest[0] === "reset") {
      const n = this.router.breaker.reset(rest[1]);
      message = n
        ? outcome("ok", rest[1] ? `circuit for ${rest[1]} closed` : `${n} circuit${n === 1 ? "" : "s"} closed`)
        : outcome("warn", rest[1] ? `no failures on record for ${rest[1]}` : "nothing to reset");
    } else if (rest[0] !== undefined) return [outcome("warn", "usage: /router breaker [reset [provider/model]]")];
    return breakerRows({
      enabled: c.enabled,
      failureThreshold: c.failureThreshold,
      cooldownMs: c.cooldownMs,
      entries: this.router.breaker.snapshot(),
      message,
    });
  }

  /** `/router explain [id]`: one logged decision in full. The id may be any unique part of it (see /router log). */
  explainView(query?: string): Row[] {
    const recs = this.router.store.readJsonl(DECISIONS_FILE, parseLogRecord);
    const decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision");
    let d: LoggedDecision | undefined;
    if (!query) d = this.router.lastDecision ?? decisions.at(-1);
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
    const tiers = this.router.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    let learned: ExplainView["learned"];
    if (d.classified && d.confidence !== null) {
      const sel = select(
        { choice: d.classified, confidence: d.confidence, probabilities: d.probabilities },
        this.router.cfg,
        {
          bias: d.bias,
          gates: d.gates,
        },
      );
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
        minConfidence: this.router.cfg.routing.minConfidence,
        onUncertain: this.router.cfg.routing.onUncertain,
        onUnavailable: this.router.cfg.routing.onUnavailable,
        defaultTier: this.router.cfg.routing.defaultTier,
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
      judges = await this.router.client.listJudges();
    } catch (err) {
      listError = errorMessage(err);
    }
    const e = this.router.cfg.evaluator.omp;
    return judgesRows({
      judges,
      listError,
      selectors: e.model,
      answeredBy: this.router.lastDecision?.evaluatorModel ?? undefined,
      lastError: this.router.lastClassifierError,
      timeoutMs: e.timeoutMs,
    });
  }

  /** `/router good|bad [note]`. */
  feedback(good: boolean, note?: string): Row[] {
    const rated = this.router.rate(good, note);
    if ("refused" in rated) return [outcome("warn", rated.refused)];
    return feedbackRows({
      good,
      tier: rated.tier,
      rank: this.router.rankOf(rated.tier),
      count: this.router.cfg.tiers.length,
      decisionId: rated.decisionId,
      learn: this.learnTiers(),
      ...this.learnMeta(),
    });
  }

  private learnMeta(): { enabled: boolean; minSamples: number; lr: number } {
    const l = this.router.cfg.learning;
    return { enabled: l.enabled, minSamples: l.minSamples, lr: l.lr };
  }

  /** Per-tier learning stats without model resolution. */
  private learnTiers(): TierView[] {
    return this.router.cfg.tiers.map((t, i) => this.learnTier(t, i));
  }

  private learnTier(t: TierConfig, i: number): TierView {
    const st = this.router.learning.tiers.get(t.name);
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
  }

  tierViews(ctx: RouterContext<M>): TierView[] {
    const pool = buildPool(ctx.models.list(), this.router.cfg.models);
    const blocked = this.router.breaker.blocked();
    return this.router.cfg.tiers.map((t, i) => {
      const v = this.learnTier(t, i);
      const m = resolveTier(t, this.router.cfg, ctx.models, { index: i, pool, blocked }).model;
      return {
        ...v,
        model: m ? modelKey(m) : undefined,
        thinking: m ? tierThinking(t, m, this.router.cfg) : t.thinking,
        price: m ? price(m) : undefined,
      };
    });
  }

  modelsView(ctx: RouterContext<M>): Row[] {
    const all = ctx.models.list();
    const pool = buildPool(all, this.router.cfg.models);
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
      filters: this.router.cfg.models,
      tiers,
    });
  }

  /** The interactive model/settings editor (TUI only). Returns the number of saved edits. */
  async configure(
    ctx: RouterContext<M>,
    loadView: () => Promise<ViewModule | undefined> = () => import("./configview.tsx"),
  ): Promise<number> {
    const host: ConfigUiHost = {
      cfg: () => this.router.cfg,
      catalog: () => ctx.models.list(),
      facade: () => ctx.models,
      currentKey: () => modelKey(ctx.models.current()),
      judges: () => this.router.client.listJudges(),
      judgeStatus: () => ({
        answeredBy: this.router.lastDecision?.evaluatorModel ?? undefined,
        error: this.router.lastClassifierError,
      }),
      apply: (c) => this.router.config.apply(c),
      undo: () => this.router.config.undo(),
      undoDepth: () => this.router.config.undoDepth(),
    };
    let changes = 0;
    let failure: unknown;
    this.router.config.beginHistory();
    try {
      // The JSX runtime only exists inside the omp host; without it the panel still works, keys only.
      const fallback = (what: string, err: unknown): undefined => {
        this.router.pi.logger.warn(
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
      this.router.config.endHistory();
      this.router.updateStatus(ctx);
    }
    return changes;
  }

  // ── /router command ──────────────────────────────────────────────────────

  async command(args: string, ctx: RouterContext<M>): Promise<Row[] | string> {
    const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
    switch (sub) {
      case "status":
        return statusRows(this.statusView(ctx));
      case "models": {
        if (rest[0] === "list" || ctx.mode !== "tui" || !ctx.hasUI) return this.modelsView(ctx);
        const n = await this.configure(ctx);
        return n ? `autorouter: ${n} setting${n === 1 ? "" : "s"} saved to ${this.router.configFile}` : "";
      }
      case "judges":
        return this.judgesView();
      case "dryrun": {
        if (rest[0] === "on" || rest[0] === "off") this.router.sessionDry = rest[0] === "on";
        else if (rest[0] !== undefined) return [outcome("warn", "usage: /router dryrun [on|off]")];
        return dryRunRows({ dry: this.router.dry, fromConfig: this.router.sessionDry === undefined });
      }
      case "breaker":
        return this.breakerView(rest);
      case "explain":
        return this.explainView(rest[0]);
      case "on":
      case "off": {
        this.router.sessionEnabled = sub === "on";
        if (sub === "on" && !this.router.cfg.enabled)
          return "routing is disabled in config (enabled: false); use `/router config set enabled true`";
        this.router.updateStatus(ctx);
        return `routing ${sub} for this session`;
      }
      case "reload":
        this.router.reload();
        this.router.updateStatus(ctx);
        return reloadRows(this.router.configFile, this.router.warnings);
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
  statusView(ctx: RouterContext<M>): StatusView {
    const d = this.router.lastDecision;
    const e = this.router.cfg.evaluator.omp;
    return {
      state: this.router.active ? "on" : this.router.cfg.enabled ? "off-session" : "off-config",
      evaluator: {
        selectors: e.model,
        timeoutMs: e.timeoutMs,
        answeredBy: d?.evaluatorModel ?? undefined,
        error: this.router.lastClassifierError,
      },
      current: { model: modelKey(ctx.models.current()), thinking: String(this.router.pi.getThinkingLevel() ?? "–") },
      tiers: this.tierViews(ctx),
      routing: {
        minConfidence: this.router.cfg.routing.minConfidence,
        onUncertain: this.router.cfg.routing.onUncertain,
        onUnavailable: this.router.cfg.routing.onUnavailable,
        defaultTier: this.router.cfg.routing.defaultTier,
        dryRun: this.router.dry,
      },
      breaker: this.router.breaker.snapshot(),
      learning: {
        enabled: this.router.cfg.learning.enabled,
        minSamples: this.router.cfg.learning.minSamples,
        judgeScoring: this.router.cfg.learning.judgeScoring,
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
      paths: { config: this.router.configFile, state: this.router.store.dir },
      warnings: this.router.warnings,
    };
  }

  configCommand(rest: string[]): Row[] {
    const [op = "show", p, ...v] = rest;
    const file = this.router.configFile;
    const usage = (t: string): Row[] => [outcome("warn", `usage: /router config ${t}`)];
    if (op === "show")
      return [kv("file", seg(file, "dim")), BLANK, ...jsonRows(p ? getPath(this.router.cfg, p) : this.router.cfg)];
    if (op === "path") return [kv("file", seg(file, "dim"))];
    if (op !== "set" && op !== "unset") return usage("show [path] | set <path> <value> | unset <path> | path");
    if (!p) return usage(op === "set" ? "set <dotted.path> <json|value>" : "unset <dotted.path>");
    if (op === "set") {
      if (!v.length) return usage("set <dotted.path> <json|value>");
      const result = this.router.config.apply({ kind: "set", path: p, value: parseCliValue(v.join(" ")) });
      return configChangeRows({ op, path: p, value: getPath(this.router.cfg, p), file, result });
    }
    if (getPath(readUserConfig(file), p) === undefined) return [outcome("warn", `${p} is not set in ${file}`)];
    return configChangeRows({ op, path: p, file, result: this.router.config.apply({ kind: "unset", path: p }) });
  }

  async testCommand(prompt: string, ctx: RouterContext<M>): Promise<Row[]> {
    if (!prompt) return [outcome("warn", "usage: /router test <prompt>   (classifies without switching)")];
    const state = buildState({ prompt, branch: [], historyMessages: 0, stateChars: this.router.stateChars() });
    const tiers = this.router.cfg.tiers.map((t, i) => ({ name: t.name, rank: i }));
    try {
      const c = await this.router.client.classify(state, this.router.cfg, { noCache: true });
      const sel = select(c, this.router.cfg, tierParams(this.router.learning, this.router.cfg));
      const tier = this.router.tier(sel.tier);
      const res = tier
        ? resolveTier(tier, this.router.cfg, ctx.models, { index: this.router.cfg.tiers.indexOf(tier) })
        : undefined;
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
          thinking: tier && res?.model ? tierThinking(tier, res.model, this.router.cfg) : undefined,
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

  /**
   * The log's end holding the last `want` decisions (fewer when the log has fewer), read from the end and
   * widened until it does or the whole log is read: a decision is followed by any number of outcome
   * records, so a fixed number of lines can hold fewer decisions than asked for.
   */
  private lastDecisions(want: number): { recs: Array<LoggedDecision | OutcomeRecord>; decisions: LoggedDecision[] } {
    for (let limit = want * 4; ; limit *= 4) {
      const recs = this.router.store.readJsonl(DECISIONS_FILE, parseLogRecord, limit);
      const decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision").slice(-want);
      if (decisions.length >= want || recs.length < limit) return { recs, decisions };
    }
  }

  logView(n: number): Row[] {
    const { recs, decisions } = this.lastDecisions(Math.max(1, n));
    const outcomes = rewardsById(recs.filter((r): r is OutcomeRecord => r.kind === "outcome"));
    const entries: LogEntry[] = decisions.map((d) => ({
      ts: d.ts,
      id: d.id,
      tier: d.selectedTier,
      tierRank: this.router.rankOf(d.selectedTier),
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
    return logRows(entries, this.router.cfg.tiers.length, this.router.store.file(DECISIONS_FILE));
  }

  learnCommand(rest: string[]): Row[] {
    const op = rest[0] ?? "show";
    const show = (message?: Row): Row[] => learnRows({ tiers: this.learnTiers(), ...this.learnMeta(), message });
    if (op === "show") return show();
    if (op === "reset") {
      this.router.mutateLearning(() => emptyLearning());
      return show(outcome("ok", "learning state reset"));
    }
    if (op === "rebuild") {
      const outcomes = this.router.store
        .readJsonl(DECISIONS_FILE, parseLogRecord)
        .filter((r): r is OutcomeRecord => r.kind === "outcome");
      this.router.mutateLearning(() => replayOutcomes(outcomes, this.router.cfg));
      return show(outcome("ok", `rebuilt from ${outcomes.length} outcomes`));
    }
    return [outcome("warn", "usage: /router learn [show|reset|rebuild]")];
  }

  async backtestCommand(rest: string[]): Promise<Row[]> {
    const live = rest.includes("--live");
    const corpus = rest.includes("--corpus");
    const li = rest.indexOf("--limit");
    const limit = li >= 0 ? Number.parseInt(rest[li + 1] ?? "", 10) || undefined : undefined;
    const recs = this.router.store.readJsonl(DECISIONS_FILE, parseLogRecord);
    let decisions = recs.filter((r): r is LoggedDecision => r.kind === "decision");
    if (limit) decisions = decisions.slice(-limit);
    const outcomes = recs.filter((r): r is OutcomeRecord => r.kind === "outcome");
    const tiers = this.router.cfg.tiers.map((t) => t.name);
    const classify = (s: SystemOneState) => this.router.client.classify(s, this.router.cfg);

    const sections = [`# autorouter backtest ${new Date(this.router.now()).toISOString()}`, ""];
    const offline = offlineBacktest(
      decisions,
      outcomes,
      this.router.cfg,
      tierParams(this.router.learning, this.router.cfg),
    );
    sections.push(renderOffline(offline, this.router.cfg), "");
    let liveReport: LiveReport | undefined;
    if (live) {
      liveReport = await liveBacktest(decisions, this.router.cfg, classify);
      sections.push(renderLive("Live re-classification of logged excerpts", liveReport, tiers), "");
    }
    let corpusReport: CorpusReport | undefined;
    let corpusItems = 0;
    if (corpus) {
      const items = this.router.store.readJsonl(CORPUS_FILE, parseCorpusItem);
      corpusItems = items.length;
      corpusReport = await corpusBacktest(items, this.router.cfg, classify);
      sections.push(
        renderLive(`Corpus (${this.router.store.file(CORPUS_FILE)})`, corpusReport, tiers, corpusReport.labeled),
        "",
      );
    }
    const reportFile = this.router.store.writeText(
      `backtest-${new Date(this.router.now()).toISOString().replace(/[:.]/g, "-")}.md`,
      sections.join("\n"),
    );
    return backtestRows({
      offline,
      live: liveReport,
      corpus: corpusReport,
      tiers,
      corpusFile: this.router.store.file(CORPUS_FILE),
      corpusEmpty: corpus && !corpusItems,
      liveNeedsExcerpts: !!liveReport && !liveReport.attempted,
      reportFile,
    });
  }
}
