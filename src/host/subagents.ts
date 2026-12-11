// Routing the steps of a long run: a model for each subagent the main agent spawns, by mapping (agent
// name or model role) or by classifying the subagent's own assignment with the judge.

import { formatCandidate } from "../domain/codes.ts";
import type { DecisionReason } from "../domain/codes.ts";
import { RUBRIC_VERSION } from "../domain/config.ts";
import { ClassifierError } from "../domain/evaluator.ts";
import type { CatalogModel } from "../domain/models.ts";
import { modelKey, resolveTier, tierThinking } from "../domain/models.ts";
import { select } from "../domain/policy.ts";
import { tierParams } from "../domain/learning.ts";
import { buildState } from "../domain/state.ts";
import { errorMessage, excerpt, isRecord, normalizeForHash, redact } from "../domain/textutil.ts";
import type { Classification, DecisionRecord } from "../domain/types.ts";
import type { RouterContext } from "./port.ts";
import { safeSessionId } from "./port.ts";
import type { Autorouter } from "./router.ts";

/** Task assignments remembered between the `task` tool call and its subagents' spawns. */
const MAX_TASK_TEXTS = 64;

/** What omp tells the router about a subagent about to be spawned (`before_subagent_spawn`). */
export interface SubagentSpawn {
  /** The agent definition's name. */
  agent?: string;
  /** The model role the spawn's patterns came from (`@task` is "task"); absent when the caller named a model. */
  modelRole?: string;
  /** The `task` tool call that dispatched the child, and the child's place in its `tasks[]`. */
  parentToolCallId?: string;
  itemIndex?: number;
}

export interface SubagentModel {
  model: string;
  note: string;
}

export class Subagents<M extends CatalogModel> {
  /** `task` tool assignments by `<toolCallId>:<item index>`, consumed when that subagent spawns. */
  private readonly taskTexts = new Map<string, string>();

  constructor(private readonly router: Autorouter<M>) {}

  /**
   * Remember the assignments of a `task` tool call so each subagent it spawns can be classified on
   * its own work (`routing.routeSubagents.classify`). Flat calls are item 0; batches prefix the
   * shared `context` to every item.
   */
  noteTaskCall(event: { toolName: string; toolCallId: string; input: unknown }): void {
    const rs = this.router.cfg.routing.routeSubagents;
    if (event.toolName !== "task" || !isRecord(event.input)) return;
    if (!this.router.active || !rs.enabled || !rs.classify) return;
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
  async model(event: SubagentSpawn, ctx?: RouterContext<M>): Promise<SubagentModel | undefined> {
    const router = this.router;
    const rs = router.cfg.routing.routeSubagents;
    const textKey =
      event.parentToolCallId !== undefined ? `${event.parentToolCallId}:${event.itemIndex ?? 0}` : undefined;
    const text = textKey ? this.taskTexts.get(textKey) : undefined;
    if (textKey) this.taskTexts.delete(textKey);
    if (!router.active || !rs.enabled) return undefined;
    const name = event.agent;
    const role = event.modelRole;
    const raw =
      (name && Object.hasOwn(rs.byAgentName, name) ? rs.byAgentName[name] : undefined) ??
      (role && Object.hasOwn(rs.byRole, role) ? rs.byRole[role] : undefined);
    if (!raw) {
      if (!rs.classify || !text || !ctx || role === undefined) return undefined;
      return this.classify(text, name ?? "task", ctx);
    }
    if (router.dry) return undefined;
    const tier = router.tier(raw);
    if (tier) {
      // Spawn patterns are post-expansion, so hand the child a concrete provider/id.
      if (!ctx) return undefined;
      const res = resolveTier(tier, router.cfg, ctx.models, {
        index: router.cfg.tiers.indexOf(tier),
        blocked: router.breaker.blocked(),
      });
      if (!res.model) {
        router.warnOnce(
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
        router.warnOnce(ctx, `sub:${raw}`, `subagent route "${raw}" did not resolve; leaving spawn unchanged`);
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
  private async classify(text: string, agent: string, ctx: RouterContext<M>): Promise<SubagentModel | undefined> {
    const router = this.router;
    const cfg = router.cfg;
    router.syncSession(ctx);
    const epoch = router.sessionEpoch;
    const dry = router.dry;
    const params = tierParams(router.learning, cfg);
    const state = buildState({ prompt: text, branch: [], historyMessages: 0, stateChars: router.stateChars() });
    const started = router.now();
    let classification: Classification | undefined;
    let selected: string | null = null;
    let reason: DecisionReason;
    try {
      classification = await router.client.classify(state, cfg);
      router.lastClassifierError = undefined;
      const sel = select(classification, cfg, params);
      selected = sel.tier;
      reason = sel.reason;
    } catch (err) {
      const msg = err instanceof ClassifierError ? `${err.code}: ${err.message}` : errorMessage(err);
      router.lastClassifierError = msg;
      reason = `unavailable:${err instanceof ClassifierError ? err.code : "error"}`;
      if (cfg.routing.onUnavailable === "default") selected = cfg.routing.defaultTier;
    }
    if (!router.sameSession(ctx, epoch)) return undefined;
    const tier = router.tier(selected);
    const blocked = router.breaker.blocked();
    const contextTokens = Math.ceil(text.length / 4);
    const res = tier
      ? resolveTier(tier, cfg, ctx.models, {
          index: cfg.tiers.indexOf(tier),
          needs: { contextTokens, images: false },
          blocked,
        })
      : undefined;
    if (tier && !res?.model) reason = `unresolved:${res?.tried.map(formatCandidate).join(", ") ?? ""}`;
    const target = res?.model;
    const thinking = target && tier ? tierThinking(tier, target, cfg) : undefined;
    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: router.newId(),
      ts: started,
      sessionId: safeSessionId(ctx),
      trigger: `subagent:${agent}`,
      promptHash: router.store.keyedHash(normalizeForHash(text)),
      excerpt: cfg.logging.promptExcerpts ? excerpt(redact(text), cfg.logging.excerptChars) : undefined,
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
      tried: res?.tried.map(formatCandidate),
      thinking,
      dryRun: dry || undefined,
      wouldSwitch: dry && target ? true : undefined,
      circuit: blocked.size ? [...blocked] : undefined,
      latencyMs: router.now() - started,
      contextTokens,
      rubric: RUBRIC_VERSION,
    };
    router.persist(decision);
    if (!target || dry || !tier) return undefined;
    return {
      model: modelKey(target),
      note: `autorouter: ${agent} classified ${tier.name} (${res?.via}) → ${modelKey(target)}`,
    };
  }
}
