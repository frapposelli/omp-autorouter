// The circuit breaker against its diagram (src/domain/breaker.ts), for every sequence of events up to
// a length, not the few a person would think to write down. The breaker keeps counters and timestamps
// and derives its state from them; the model below keeps the state itself, as the diagram draws it.
// The two must agree after every step.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import type { CircuitState } from "../src/domain/breaker.ts";
import { defined } from "./helpers.ts";
import { CircuitBreaker } from "../src/domain/breaker.ts";

const COOLDOWN = 1000;
const MODELS = ["a", "b"] as const;
type Model = (typeof MODELS)[number];

type Event =
  | { type: "failure"; model: Model }
  | { type: "success"; model: Model }
  | { type: "reset"; model?: Model }
  /** Time passes: less than a cooldown, or a whole one. */
  | { type: "wait"; ms: number };

const EVENTS: Event[] = [
  ...MODELS.flatMap((model): Event[] => [
    { type: "failure", model },
    { type: "success", model },
  ]),
  { type: "reset", model: "a" },
  { type: "reset" },
  { type: "wait", ms: COOLDOWN / 2 },
  { type: "wait", ms: COOLDOWN },
];

/** The diagram, one circuit: where it is, and what it takes to leave. */
type Circuit =
  | { state: "closed"; failures: number }
  | { state: "open"; since: number }
  /** The cooldown has passed: the next result decides. */
  | { state: "half-open" };

const CLOSED: Circuit = { state: "closed", failures: 0 };

/** One step of the diagram. `opened`: this event is the one that took the model out of rotation. */
function step(c: Circuit, event: Event, threshold: number, now: number): { next: Circuit; opened: boolean } {
  switch (event.type) {
    case "success":
    case "reset":
      return { next: CLOSED, opened: false };
    case "wait":
      return { next: c.state === "open" && now - c.since >= COOLDOWN ? { state: "half-open" } : c, opened: false };
    case "failure":
      // Still failing while open: the cooldown starts over, and nobody is told again.
      if (c.state === "open") return { next: { state: "open", since: now }, opened: false };
      // The trial failed.
      if (c.state === "half-open") return { next: { state: "open", since: now }, opened: true };
      return c.failures + 1 >= threshold
        ? { next: { state: "open", since: now }, opened: true }
        : { next: { state: "closed", failures: c.failures + 1 }, opened: false };
  }
}

/** Every sequence of `length` events, each prefix visited once: calls `visit` with the path so far. */
function eachSequence(length: number, visit: (path: Event[]) => void, path: Event[] = []): void {
  if (path.length === length) return;
  for (const event of EVENTS) {
    path.push(event);
    visit(path);
    eachSequence(length, visit, path);
    path.pop();
  }
}

/** Replays `path` on a fresh breaker and a fresh model, comparing them after every event. */
function replay(path: Event[], threshold: number): void {
  let now = 5000;
  const breaker = new CircuitBreaker(
    () => ({ enabled: true, failureThreshold: threshold, cooldownMs: COOLDOWN }),
    () => now,
  );
  const model: Record<Model, Circuit> = { a: CLOSED, b: CLOSED };
  /**
   * Fails naming the sequence that led here. The sequence is only written out for a failure: this
   * runs two million times, and writing it every time was most of the test's run time.
   */
  const agree = (what: string, actual: string | number | boolean | undefined, expected: typeof actual) => {
    if (actual === expected) return;
    const sequence = path.map(
      (e) => `${e.type}${"model" in e && e.model ? `(${e.model})` : ""}${"ms" in e ? `(${e.ms})` : ""}`,
    );
    assert.equal(actual, expected, `${what} after ${sequence.join(" ")}`);
  };

  for (const event of path) {
    let reported: boolean | undefined;
    if (event.type === "wait") now += event.ms;
    else if (event.type === "failure") reported = breaker.failure(event.model, "retry");
    else if (event.type === "success") breaker.success(event.model);
    else breaker.reset(event.model);

    for (const m of MODELS) {
      // An event about one model is no event for the other, except time and "reset all".
      const mine =
        event.type === "wait" || (event.type === "reset" && !event.model) || ("model" in event && event.model === m);
      if (!mine) continue;
      const { next, opened } = step(model[m], event, threshold, now);
      model[m] = next;
      if (event.type === "failure") agree('"opened"', reported, opened);
    }
    // Time moves every open circuit, whatever the event was.
    for (const m of MODELS) model[m] = step(model[m], { type: "wait", ms: 0 }, threshold, now).next;

    agree("states", MODELS.map((m) => breaker.state(m)).join(), MODELS.map((m) => model[m].state).join());
    agree("blocked", [...breaker.blocked()].sort().join(), MODELS.filter((m) => model[m].state === "open").join());
    // What `/router breaker` lists: the models with failures on record, open circuits first.
    const listed = breaker.snapshot();
    const rank: Record<CircuitState, number> = { open: 0, "half-open": 1, closed: 2 };
    const onRecord = MODELS.filter((m) => {
      const c = model[m];
      return c.state !== "closed" || c.failures > 0;
    });
    agree(
      "listed",
      listed.map((s) => s.key).join(),
      onRecord.sort((x, y) => rank[model[x].state] - rank[model[y].state] || x.localeCompare(y)).join(),
    );
    for (const status of listed) {
      const c = model[status.key === "a" ? "a" : "b"];
      agree("retry in,", status.retryInMs, c.state === "open" ? COOLDOWN - (now - c.since) : 0);
      agree("a countdown only for an open circuit,", status.retryInMs > 0, status.state === "open");
    }
  }
}

test("circuit breaker: after every sequence of failures, successes, resets and waits, it is where its diagram says", () => {
  let sequences = 0;
  for (const threshold of [1, 2, 3]) {
    // Long enough to open a circuit at this threshold, wait it out, fail the trial and wait again.
    eachSequence(threshold + 3, (path) => {
      // Only whole sequences are replayed: replay checks every prefix on its way.
      if (path.length !== threshold + 3) return;
      replay([...path], threshold);
      sequences++;
    });
  }
  assert.equal(sequences, 8 ** 4 + 8 ** 5 + 8 ** 6);
});

test("circuit breaker: switched off, nothing opens and nothing is blocked, whatever happens", () => {
  let now = 0;
  const breaker = new CircuitBreaker(
    () => ({ enabled: false, failureThreshold: 1, cooldownMs: COOLDOWN }),
    () => now,
  );
  eachSequence(4, (path) => {
    const event = defined(path[path.length - 1], "an event");
    if (event.type === "wait") now += event.ms;
    else if (event.type === "failure") assert.equal(breaker.failure(event.model, "retry"), false);
    else if (event.type === "success") breaker.success(event.model);
    else breaker.reset(event.model);
    assert.equal(breaker.blocked().size, 0);
    assert.deepEqual(breaker.snapshot(), []);
  });
});
