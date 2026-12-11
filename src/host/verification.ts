// Objective checks (tests, lint, build) when the main agent is about to stop after a routed prompt.
// A failure is fed back to the agent as a continuation and to the learner as a quality signal; after
// `verify.escalateAfter` failures the session moves one tier up before the next attempt.

import { formatCandidate } from "../domain/codes.ts";
import { RUBRIC_VERSION } from "../domain/config.ts";
import { tierParams } from "../domain/learning.ts";
import type { CatalogModel } from "../domain/models.ts";
import { modelKey, resolveTier, tierThinking } from "../domain/models.ts";
import { errorMessage } from "../domain/textutil.ts";
import type { DecisionRecord } from "../domain/types.ts";
import type { RouterContext } from "./port.ts";
import { safeSessionId } from "./port.ts";
import type { Autorouter } from "./router.ts";

/** First line of the continuation handed to the agent; a prompt carrying it is never routed. */
export const VERIFY_MARKER = "[autorouter verify]";

/** Tools whose successful result means the run changed files (`verify.onlyAfterEdits`). */
const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "ast_edit", "resolve", "task"]);

/** Verification state for the latest routed prompt of the session. */
interface VerifyRun {
  /** The session this run belongs to (`Autorouter.sameSession`). */
  epoch: number;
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

type CheckResult =
  { ok: true } | { ok: false; command: string; code: number; killed: boolean; output: string; aborted?: boolean };

/** What `session_stop` may answer: nothing, or a continuation for the agent. */
export type Continuation = { continue: true; additionalContext: string };

export class Verification<M extends CatalogModel> {
  private run: VerifyRun | undefined;

  constructor(private readonly router: Autorouter<M>) {}

  /**
   * A prompt was routed (or classified and kept): it starts a new verification run. `decision` is
   * what `route` answered, undefined when the prompt was skipped, deduplicated or is a verification
   * continuation, which is part of the run it checks. A dry run switched nothing: nothing is verified.
   */
  begin(decision: DecisionRecord | undefined): void {
    if (!decision) return;
    const turn = this.router.turn;
    this.run = decision.dryRun
      ? undefined
      : {
          epoch: this.router.sessionEpoch,
          decisionId: turn?.decisionId,
          tier: turn?.tier ?? null,
          attempts: 0,
          failures: 0,
          dirty: false,
        };
  }

  /** A tool finished in the main session: a successful edit marks the run as needing verification. */
  noteToolResult(event: { toolName: string; isError: boolean }): void {
    if (this.run && EDIT_TOOLS.has(event.toolName) && !event.isError) this.run.dirty = true;
  }

  /**
   * The main agent is about to stop. Run the configured checks; on failure, credit the routed tier
   * with a failure, escalate one tier after `escalateAfter` failures, and hand the agent the failing
   * output as a continuation, up to `maxAttempts` passes per prompt.
   */
  async onSessionStop(ctx: RouterContext<M>, signal?: AbortSignal): Promise<Continuation | undefined> {
    const router = this.router;
    const v = router.cfg.verify;
    const run = this.run;
    if (!router.active || router.dry || !v.enabled || !v.commands.length || !run) return undefined;
    if (!router.sameSession(ctx, run.epoch)) return undefined;
    if (v.onlyAfterEdits && !run.dirty) return undefined;
    if (run.attempts >= v.maxAttempts) return undefined;
    run.attempts++;
    run.dirty = false;
    const result = await this.runChecks(ctx, signal);
    // The session moved on (/new) or the stop was aborted while the checks ran: nothing to report.
    if (this.run !== run || !router.sameSession(ctx, run.epoch) || signal?.aborted) return undefined;
    if (!result.ok && result.aborted) return undefined;
    const weight = router.cfg.learning.verifyWeight;
    if (result.ok) {
      if (run.decisionId && run.tier && weight > 0)
        router.reward({
          id: run.decisionId,
          tier: run.tier,
          reward: weight,
          source: "verify_pass",
          note: `attempt ${run.attempts}`,
        });
      if (ctx.hasUI) ctx.ui.notify(`autorouter: checks pass (attempt ${run.attempts})`, "info");
      this.run = undefined;
      return undefined;
    }
    const what = `\`${result.command}\` ${result.killed ? "timed out" : `exited with code ${result.code}`}`;
    if (run.decisionId && run.tier && weight > 0)
      router.reward({
        id: run.decisionId,
        tier: run.tier,
        reward: -weight,
        source: "verify_fail",
        note: `${result.command} → ${result.killed ? "timeout" : result.code}`,
      });
    run.failures++;
    if (run.attempts >= v.maxAttempts) {
      router.warnOnce(
        ctx,
        `verify:${run.decisionId}:${run.attempts}`,
        `checks still failing after ${run.attempts} attempt${run.attempts === 1 ? "" : "s"} (${what}); stopping`,
      );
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
  private async runChecks(ctx: RouterContext<M>, signal?: AbortSignal): Promise<CheckResult> {
    const v = this.router.cfg.verify;
    for (const command of v.commands) {
      let r: { stdout: string; stderr: string; code: number; killed: boolean };
      try {
        r = await this.router.pi.exec("sh", ["-c", command], { timeout: v.timeoutMs, cwd: ctx.cwd, signal });
      } catch (err) {
        return {
          ok: false,
          command,
          code: -1,
          killed: false,
          output: `could not run: ${errorMessage(err)}`,
          aborted: signal?.aborted,
        };
      }
      if (signal?.aborted) return { ok: false, command, code: r.code, killed: r.killed, output: "", aborted: true };
      if (r.code !== 0 || r.killed) {
        const out = [r.stdout, r.stderr]
          .map((x) => x.trimEnd())
          .filter(Boolean)
          .join("\n");
        return {
          ok: false,
          command,
          code: r.code,
          killed: r.killed,
          output: out.length > v.outputChars ? `…${out.slice(-v.outputChars)}` : out,
        };
      }
    }
    return { ok: true };
  }

  /**
   * Move the session one tier above the run's tier, logged as a decision (trigger `verify`) that
   * later verification results are credited to. Returns "tier (provider/id)", or undefined when
   * there is no tier above, no model fits, or the switch was refused.
   */
  private async escalate(run: VerifyRun, ctx: RouterContext<M>): Promise<string | undefined> {
    const router = this.router;
    const cfg = router.cfg;
    const i = cfg.tiers.findIndex((t) => t.name === run.tier);
    const next = i >= 0 ? cfg.tiers[i + 1] : undefined;
    if (!next) return undefined;
    const currentKey = modelKey(ctx.models.current()) || undefined;
    const contextTokens = ctx.getContextUsage()?.tokens ?? 0;
    const res = resolveTier(next, cfg, ctx.models, {
      index: i + 1,
      needs: { contextTokens, images: false, currentKey },
      blocked: router.breaker.blocked(),
    });
    if (!res.model) return undefined;
    try {
      await router.apply(res.model, next, ctx);
    } catch (err) {
      router.noteFailure(ctx, modelKey(res.model), `switch failed: ${errorMessage(err)}`);
      return undefined;
    }
    const target = modelKey(res.model);
    if (modelKey(ctx.models.current()) !== target) return undefined;
    const params = tierParams(router.learning, cfg);
    const decision: DecisionRecord = {
      v: 1,
      kind: "decision",
      id: router.newId(),
      ts: router.now(),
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
      tried: res.tried.map(formatCandidate),
      thinking: tierThinking(next, res.model, cfg),
      latencyMs: 0,
      contextTokens,
      rubric: RUBRIC_VERSION,
    };
    router.persist(decision);
    // The next prompt must not read this switch as a manual override of the previous decision.
    router.adopt(decision, { tier: next.name, modelKey: target });
    run.decisionId = decision.id;
    run.tier = next.name;
    run.failures = 0;
    router.updateStatus(ctx, decision);
    if (ctx.hasUI) ctx.ui.notify(`autorouter: checks failing, moving up to ${next.name} → ${target}`, "warning");
    return `${next.name} (${target})`;
  }
}
