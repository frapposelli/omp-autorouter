// A routed turn, from the switch to the prompt after it: what may be charged for it, to whom, and how
// often. A pure state machine: `turnStep` takes the turn and what happened and answers the new turn
// and the effects (a reward to record, a failure or success for the model's circuit, a request to
// score the answer). The host applies the effects.

import { THINKING_LEVELS } from "./types.ts";

export interface Turn {
  readonly decisionId: string;
  readonly tier: string;
  /** provider/id the router switched to (or kept) for this decision. */
  readonly modelKey: string;
  /** Something already said this turn was not a clean one: no clean-turn reward follows, and no second penalty. */
  readonly penalized: boolean;
  /** The turn ended (agent_end). */
  readonly settled: boolean;
  /** omp replaced the model with a fallback: a different model at the next prompt is not the user's doing. */
  readonly fallbackApplied: boolean;
  /** A retry, fallback or error was already counted against this model's circuit. */
  readonly failed: boolean;
  /** Redacted, bounded prompt kept in memory only for judge scoring. */
  readonly prompt?: string;
}

/** What can happen to a turn. Model names are as the host reports them at that moment. */
export type TurnEvent =
  /** The next prompt arrives while the session is on `currentModel` ("" when it has none). */
  | { type: "next_prompt"; currentModel: string }
  /** The provider retried. */
  | { type: "retry"; currentModel?: string }
  /** omp switched to a fallback model after errors; `from` names the model that failed, as omp names it. */
  | { type: "fallback"; from?: string }
  /** The turn ended, cleanly or with an error as its last word. */
  | { type: "end"; inError: boolean; currentModel?: string }
  /** `/router good|bad` about the decision `decisionId`. */
  | { type: "feedback"; decisionId: string; good: boolean };

export type TurnEffect =
  /** Record an outcome for the turn's decision and tier. */
  | { type: "reward"; reward: number; source: "override" | "auto_retry" | "turn_ok"; note?: string }
  /** Count a failure against the turn's model. */
  | { type: "failure"; why: string }
  /** The turn's model worked: clear its failure streak. */
  | { type: "success" }
  /** Ask the judge whether the tier was adequate for this turn. */
  | { type: "score" };

/** The settings a step reads (`learning.*`), as they are when the event happens. */
export interface TurnWeights {
  overrideNegativeWeight: number;
  retryNegativeWeight: number;
  autoPositiveWeight: number;
  judgeScoring: boolean;
}

export function startTurn(turn: Pick<Turn, "decisionId" | "tier" | "modelKey" | "prompt">): Turn {
  return { ...turn, penalized: false, settled: false, fallbackApplied: false, failed: false };
}

/** The `:level` suffixes omp may append to a model name. */
const THINKING_SUFFIXES = THINKING_LEVELS.filter((l) => l !== "default").map((l) => `:${l}`);

/** `from` as omp names a model ("provider/id" or a bare id, optionally `:thinking`) is the router's "provider/id" key. */
export function sameModelRef(from: string, key: string): boolean {
  const named = from.trim().toLowerCase();
  const suffix = THINKING_SUFFIXES.find((s) => named.endsWith(s));
  const f = suffix ? named.slice(0, -suffix.length) : named;
  const k = key.toLowerCase();
  return f === k || f === k.slice(k.indexOf("/") + 1);
}

/**
 * The rules, in one place:
 * - A failure is charged to the model's circuit at most once per turn, and only while the session is
 *   still on the model the router picked (after a manual /model the failure is not the router's).
 * - At most one automatic penalty per turn (a provider retry, or the user's override, which may come after a
 *   clean end), and at most one clean-turn reward, never after a penalty.
 * - A model is cleared (`success`) only by a clean end with nothing charged before it.
 */
export function turnStep(turn: Turn, event: TurnEvent, w: TurnWeights): { turn: Turn; effects: TurnEffect[] } {
  const same = { turn, effects: [] };
  switch (event.type) {
    case "next_prompt": {
      // The user switched models by hand after a routed turn: the routing was likely wrong.
      if (turn.penalized || turn.fallbackApplied) return same;
      if (!event.currentModel || event.currentModel === turn.modelKey) return same;
      return {
        turn: { ...turn, penalized: true },
        effects:
          w.overrideNegativeWeight > 0
            ? [
                {
                  type: "reward",
                  reward: -w.overrideNegativeWeight,
                  source: "override",
                  note: `${turn.modelKey}→${event.currentModel}`,
                },
              ]
            : [],
      };
    }
    case "retry": {
      if (turn.settled || turn.failed) return same;
      if (event.currentModel !== undefined && event.currentModel !== turn.modelKey) return same;
      const effects: TurnEffect[] = [{ type: "failure", why: "provider retry" }];
      if (!turn.penalized && w.retryNegativeWeight > 0)
        effects.push({ type: "reward", reward: -w.retryNegativeWeight, source: "auto_retry" });
      return { turn: { ...turn, failed: true, penalized: true }, effects };
    }
    case "fallback": {
      const next = { ...turn, fallbackApplied: true };
      if (turn.failed || turn.settled || event.from === undefined || !sameModelRef(event.from, turn.modelKey))
        return { turn: next, effects: [] };
      return { turn: { ...next, failed: true }, effects: [{ type: "failure", why: "provider fallback" }] };
    }
    case "end": {
      if (turn.settled) return same;
      const settled = { ...turn, settled: true };
      // A turn that ends in an error was not retried to success: not a clean turn, whatever the cause.
      if (event.inError) {
        const ours = event.currentModel === undefined || event.currentModel === turn.modelKey;
        return !turn.failed && ours
          ? { turn: { ...settled, failed: true }, effects: [{ type: "failure", why: "turn ended in an error" }] }
          : { turn: settled, effects: [] };
      }
      const effects: TurnEffect[] = [];
      if (!turn.failed && !turn.penalized) effects.push({ type: "success" });
      if (!turn.penalized && w.autoPositiveWeight > 0)
        effects.push({ type: "reward", reward: w.autoPositiveWeight, source: "turn_ok" });
      if (w.judgeScoring && turn.prompt) effects.push({ type: "score" });
      return { turn: settled, effects };
    }
    case "feedback":
      // `/router bad` is the penalty: neither an override penalty nor a clean-turn reward follows it.
      return event.decisionId === turn.decisionId && !event.good
        ? { turn: { ...turn, penalized: true }, effects: [] }
        : same;
  }
}
