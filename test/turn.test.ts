import { test } from "bun:test";
import * as assert from "node:assert/strict";
import type { Turn, TurnEffect, TurnEvent, TurnWeights } from "../src/domain/turn.ts";
import { sameModelRef, startTurn, turnStep } from "../src/domain/turn.ts";

const WEIGHTS: TurnWeights = {
  overrideNegativeWeight: 0.5,
  retryNegativeWeight: 0.2,
  autoPositiveWeight: 0.1,
  judgeScoring: true,
};
const fresh = (): Turn => startTurn({ decisionId: "d1", tier: "simple", modelKey: "local/qwen", prompt: "p" });

/** Everything that can happen to a turn on `local/qwen`, in every variant the rules tell apart. */
const EVENTS: TurnEvent[] = [
  { type: "next_prompt", currentModel: "local/qwen" },
  { type: "next_prompt", currentModel: "cloud/top" },
  { type: "next_prompt", currentModel: "" },
  { type: "retry" },
  { type: "retry", currentModel: "local/qwen" },
  { type: "retry", currentModel: "cloud/top" },
  { type: "fallback" },
  { type: "fallback", from: "qwen:high" },
  { type: "fallback", from: "cloud/top" },
  { type: "end", inError: false },
  { type: "end", inError: true },
  { type: "end", inError: true, currentModel: "cloud/top" },
  { type: "feedback", decisionId: "d1", good: false },
  { type: "feedback", decisionId: "d1", good: true },
  { type: "feedback", decisionId: "other", good: false },
];

function run(events: readonly TurnEvent[], w = WEIGHTS): { turn: Turn; effects: TurnEffect[] } {
  let turn = fresh();
  const effects: TurnEffect[] = [];
  for (const e of events) {
    const step = turnStep(turn, e, w);
    turn = step.turn;
    effects.push(...step.effects);
  }
  return { turn, effects };
}

test("a turn: the usual courses", () => {
  assert.deepEqual(run([{ type: "end", inError: false }]).effects, [
    { type: "success" },
    { type: "reward", reward: 0.1, source: "turn_ok" },
    { type: "score" },
  ]);
  // The user moves to another model after the turn: one penalty, with the switch as its note.
  assert.deepEqual(
    run([
      { type: "end", inError: false },
      { type: "next_prompt", currentModel: "cloud/top" },
    ]).effects.at(-1),
    { type: "reward", reward: -0.5, source: "override", note: "local/qwen→cloud/top" },
  );
  // A retry on the router's model: the circuit is charged and the tier's statistics, and the end is not a clean one.
  assert.deepEqual(
    run([
      { type: "retry", currentModel: "local/qwen" },
      { type: "end", inError: false },
    ]).effects,
    [
      { type: "failure", why: "provider retry" },
      { type: "reward", reward: -0.2, source: "auto_retry" },
      { type: "score" },
    ],
  );
  // A retry after the user switched models by hand is not the router's failure.
  assert.deepEqual(run([{ type: "retry", currentModel: "cloud/top" }]).effects, []);
  // A failed-over turn counts as clean for the tier: the fallback charges the router's model circuit (and only that),
  // the turn still earns its clean-turn reward, and the model omp moved to is not an override.
  assert.deepEqual(
    run([
      { type: "fallback", from: "qwen:high" },
      { type: "end", inError: false },
      { type: "next_prompt", currentModel: "cloud/top" },
    ]).effects,
    [
      { type: "failure", why: "provider fallback" },
      { type: "reward", reward: 0.1, source: "turn_ok" },
      { type: "score" },
    ],
  );
  // A retry after the fallback changes nothing: the failure was already counted.
  assert.deepEqual(
    run([
      { type: "fallback", from: "qwen:high" },
      { type: "retry", currentModel: "cloud/top" },
      { type: "end", inError: false },
    ]).effects,
    [
      { type: "failure", why: "provider fallback" },
      { type: "reward", reward: 0.1, source: "turn_ok" },
      { type: "score" },
    ],
  );
  // `/router bad` is the penalty: no clean-turn reward, no override penalty after it.
  assert.deepEqual(
    run([
      { type: "feedback", decisionId: "d1", good: false },
      { type: "end", inError: false },
      { type: "next_prompt", currentModel: "cloud/top" },
    ]).effects,
    [{ type: "score" }],
  );
  // Weights of zero switch the rewards off, not the circuit.
  const off = {
    ...WEIGHTS,
    overrideNegativeWeight: 0,
    retryNegativeWeight: 0,
    autoPositiveWeight: 0,
    judgeScoring: false,
  };
  assert.deepEqual(run([{ type: "retry" }, { type: "end", inError: false }], off).effects, [
    { type: "failure", why: "provider retry" },
  ]);
  assert.deepEqual(run([{ type: "end", inError: false }], off).effects, [{ type: "success" }]);
});

test("a turn: omp's names for a model are recognised as the router's key", () => {
  for (const from of ["local/qwen", "qwen", "LOCAL/QWEN", " local/qwen:high ", "qwen:xhigh"])
    assert.equal(sameModelRef(from, "local/qwen"), true, from);
  for (const from of ["cloud/qwen", "qwen2", "local/qwen:fast", ""])
    assert.equal(sameModelRef(from, "local/qwen"), false, from);
});

test("a turn: whatever happens, in whatever order, nothing is charged twice or to the wrong model", () => {
  // Every sequence of up to four events (15 + 15² + 15³ + 15⁴ = 54,240 of them).
  let checked = 0;
  const walk = (prefix: TurnEvent[]): void => {
    if (prefix.length) {
      checked++;
      const { effects } = run(prefix);
      const where = (): string => JSON.stringify(prefix);
      const count = (type: TurnEffect["type"]): number => effects.filter((e) => e.type === type).length;
      const rewards = effects.filter((e) => e.type === "reward");
      assert.ok(count("failure") <= 1, `the circuit is charged at most once: ${where()}`);
      const penalties = rewards.filter((r) => r.source !== "turn_ok");
      assert.ok(penalties.length <= 1, `at most one automatic penalty: ${where()}`);
      assert.ok(rewards.length - penalties.length <= 1, `at most one clean-turn reward: ${where()}`);
      const cleanAt = effects.findIndex((e) => e.type === "reward" && e.source === "turn_ok");
      const penaltyAt = effects.findIndex((e) => e.type === "reward" && e.source !== "turn_ok");
      assert.ok(
        cleanAt < 0 || penaltyAt < 0 || cleanAt < penaltyAt,
        `no clean-turn reward after a penalty: ${where()}`,
      );
      assert.ok(count("success") <= 1 && count("score") <= 1, `one end at most: ${where()}`);
      const failedAt = effects.findIndex((e) => e.type === "failure");
      const clearedAt = effects.findIndex((e) => e.type === "success");
      assert.ok(failedAt < 0 || clearedAt < 0, `a model is not both charged and cleared: ${where()}`);
      // A clean-turn reward only for a turn whose first end was a clean one, and never after `/router bad`.
      if (rewards.some((r) => r.source === "turn_ok")) {
        const end = prefix.find((e) => e.type === "end");
        assert.ok(end && !end.inError, `clean-turn reward without a clean end: ${where()}`);
        const before = prefix.slice(0, prefix.indexOf(end));
        assert.ok(
          !before.some((e) => e.type === "feedback" && e.decisionId === "d1" && !e.good),
          `clean-turn reward after /router bad: ${where()}`,
        );
      }
      // The circuit of the router's model is charged only for something that happened on that model:
      // a retry or an error while the session was (as far as is known) still on it, or a fallback away from it.
      const onOurModel = prefix.some(
        (e) =>
          (e.type === "retry" && e.currentModel !== "cloud/top") ||
          (e.type === "end" && e.inError && e.currentModel !== "cloud/top") ||
          (e.type === "fallback" && e.from === "qwen:high"),
      );
      if (!onOurModel) assert.equal(count("failure"), 0, `charged for another model's failure: ${where()}`);
    }
    if (prefix.length < 4) for (const e of EVENTS) walk([...prefix, e]);
  };
  walk([]);
  assert.equal(checked, 15 + 15 ** 2 + 15 ** 3 + 15 ** 4);
});

test("a turn: a step never changes the turn it was given", () => {
  const turn = Object.freeze(fresh());
  for (const e of EVENTS) assert.doesNotThrow(() => turnStep(turn, e, WEIGHTS));
});
