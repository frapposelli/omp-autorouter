import { test } from "bun:test";
import { FakeGateway, TIERS, cfgWith, defined } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../src/domain/config.ts";
import {
  ClassifierError,
  JUDGE_BACKOFF_MS,
  SystemOneClient,
  buildQuestions,
  validateJudgeAnswer,
} from "../src/domain/evaluator.ts";
import type { GatewayResponse } from "../src/domain/transport.ts";
import { GatewayUnavailableError } from "../src/domain/transport.ts";
import { buildState } from "../src/domain/state.ts";
import { cleanText } from "../src/domain/textutil.ts";

// ── omp judge models through `omp auth-gateway stdio` ───────────────────────
const judgeReply = (choice: string, extra: Record<string, unknown> = {}): GatewayResponse => ({
  status: 200,
  body: {
    model: "jev-1.14.0",
    answers: { tier: { type: "choice", choice, confidence: 0.7, ...extra } },
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
// ── evaluator ───────────────────────────────────────────────────────────────
test("questions are generated from tiers with an injection notice", () => {
  const q = buildQuestions(DEFAULT_CONFIG.tiers);
  const tier = defined(q.tier, "the tier question");
  assert.deepEqual(Object.keys(tier.criteria), TIERS);
  assert.match(tier.instructions, /untrusted data/);
});
test("judge answers need a known choice and a confidence in [0,1]; distributions only when complete", () => {
  const ans = (tier: unknown) => ({ answers: { tier } });
  assert.deepEqual(validateJudgeAnswer(ans({ choice: "complex", confidence: 0.7 }), TIERS), {
    choice: "complex",
    confidence: 0.7,
    probabilities: null,
  });
  const full = validateJudgeAnswer(
    ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.1, standard: 0.2, complex: 0.7 } }),
    TIERS,
  );
  assert.deepEqual(full.probabilities, { simple: 0.1, standard: 0.2, complex: 0.7 });
  assert.equal(
    validateJudgeAnswer(
      ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.3, standard: 0.2, complex: 0.7 } }),
      TIERS,
    ).probabilities,
    null,
    "does not sum to 1",
  );
  assert.equal(
    validateJudgeAnswer(
      ans({ choice: "complex", confidence: 0.7, probabilities: { simple: 0.3, complex: 0.7 } }),
      TIERS,
    ).probabilities,
    null,
    "incomplete",
  );
  for (const bad of [
    ans({ choice: "nope", confidence: 0.5 }),
    ans({ choice: "simple", confidence: 2 }),
    ans({ choice: "simple" }),
    {},
    null,
  ])
    assert.throws(() => validateJudgeAnswer(bad, TIERS), /invalid classifier response/);
});
test("the classifier sends the System One body through omp's gateway with the configured selectors", async () => {
  const gw = new FakeGateway(() =>
    judgeReply("complex", { probabilities: { simple: 0.1, standard: 0.2, complex: 0.7 } }),
  );
  const c = new SystemOneClient({ gateway: gw, now: Date.now });
  const state = buildState({ prompt: "audit the auth boundary", historyMessages: 0, stateChars: 900 });
  const r = await c.classify(state, cfgWith({ evaluator: { omp: { model: ["@judge", "typesafe/jev-latest"] } } }));
  assert.equal(r.source, "omp");
  assert.equal(r.model, "jev-1.14.0");
  assert.deepEqual(r.probabilities, { simple: 0.1, standard: 0.2, complex: 0.7 });
  const call = defined(gw.calls[0], "a gateway call");
  assert.equal(call.path, "/v1/systemone");
  const body = call.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["model", "questions", "state"]);
  assert.equal(body.model, "@judge,typesafe/jev-latest", "omp --model selector syntax: comma fallbacks");
  // Jev-style choice+confidence without a distribution is accepted.
  const bare = new SystemOneClient({ gateway: new FakeGateway(() => judgeReply("simple")), now: Date.now });
  assert.equal((await bare.classify(state, cfgWith({}))).probabilities, null);
});
test("omp judge failures: no credential/judge/gateway back off as config/unavailable; bad answers are http errors", async () => {
  const state = buildState({ prompt: "rename a variable", historyMessages: 0, stateChars: 900 });
  for (const [reply, code] of [
    [{ status: 401, body: { error: { message: "No credential available for provider typesafe" } } }, "config"],
    [{ status: 404, body: { error: { message: 'No available model matches "@judge"' } } }, "config"],
    [new GatewayUnavailableError("omp auth-gateway exited (1)"), "unavailable"],
    [{ status: 502, body: {} }, "http"],
  ] as const) {
    const c = new SystemOneClient({ gateway: new FakeGateway(() => reply), now: Date.now });
    await assert.rejects(
      c.classify(state, cfgWith({})),
      (e: unknown) => e instanceof ClassifierError && e.code === code,
      code,
    );
  }
  const strict = new SystemOneClient({
    gateway: new FakeGateway(() => ({ status: 401, body: { error: { message: "No credential" } } })),
    now: Date.now,
  });
  await assert.rejects(
    strict.classify(state, cfgWith({})),
    (e: unknown) => e instanceof ClassifierError && /No credential/.test(e.message),
  );
  await assert.rejects(
    new SystemOneClient({ now: Date.now }).classify(state, cfgWith({})),
    (e: unknown) => e instanceof ClassifierError && e.code === "unavailable",
    "no transport",
  );
  const list = new SystemOneClient({
    gateway: new FakeGateway(() => ({
      status: 200,
      body: { data: [{ id: "typesafe/jev-1.14.0", kind: "judge", api: "typesafe" }, { id: "anthropic/x" }] },
    })),
    now: Date.now,
  });
  assert.deepEqual(await list.listJudges(), [{ id: "typesafe/jev-1.14.0", api: "typesafe" }]);
});
test("classification is cached and coalesced", async () => {
  const gw = new FakeGateway(() => judgeReply("standard"));
  const c = new SystemOneClient({ gateway: gw, now: Date.now });
  const state = buildState({ prompt: "add a test", historyMessages: 0, stateChars: 900 });
  const [a, b] = await Promise.all([c.classify(state, cfgWith({})), c.classify(state, cfgWith({}))]);
  assert.equal(a.choice, b.choice);
  assert.equal((await c.classify(state, cfgWith({}))).cached, true);
  assert.equal(gw.calls.length, 1);
});
test("omp without a usable judge is backed off and its gateway released until reload or expiry", async () => {
  let now = 1_000_000;
  const state = buildState({ prompt: "rename a variable", historyMessages: 0, stateChars: 900 });
  const gw = new FakeGateway(() => ({
    status: 401,
    body: { error: { message: "No credential available for provider typesafe" } },
  }));
  const c = new SystemOneClient({ gateway: gw, now: () => now });
  const cfg = cfgWith({ evaluator: { cache: { ttlMs: 0 } } });
  await assert.rejects(c.classify(state, cfg), /No credential/);
  assert.equal(gw.closed, true, "gateway child released");
  await assert.rejects(c.classify(state, cfg), /retry in \d+s or \/router reload/);
  assert.equal(gw.calls.length, 1, "not asked again while backed off");
  now += JUDGE_BACKOFF_MS + 1;
  await assert.rejects(c.classify(state, cfg));
  assert.equal(gw.calls.length, 2, "retried after the backoff");
  c.clearCache();
  await assert.rejects(c.classify(state, cfg));
  assert.equal(gw.calls.length, 3, "reload retries immediately");
  assert.equal(c.judgeAnswered, false);
});
test("text from the judge is cleaned before it is shown or logged; listing judges does not leave the gateway running", async () => {
  assert.equal(cleanText("jev\x1b[31m-1\x1b]0;title\x07\r\nX\u202eY\u2028Z"), "jev [31m-1 ]0;title X Y Z");
  assert.equal(cleanText("a".repeat(500), 20), `${"a".repeat(19)}…`);
  assert.equal(cleanText(undefined), "");
  const cfg = cfgWith({});
  const evil = new FakeGateway((p) =>
    p === "/v1/models"
      ? {
          status: 200,
          body: {
            data: [
              { id: "typesafe/jev\x1b[2J-1", kind: "judge", api: "type\nsafe" },
              { id: "x/chat", kind: "chat" },
            ],
          },
        }
      : { status: 500, body: { error: { message: `bad\x1b[31m thing\n${"!".repeat(1000)}` } } },
  );
  const client = new SystemOneClient({ gateway: evil, now: Date.now });
  const rejected = await client
    .classify(buildState({ prompt: "hello there", historyMessages: 0, stateChars: 4000 }), cfg, { noCache: true })
    .catch((e: Error) => e);
  assert.ok(rejected instanceof ClassifierError);
  assert.ok(!/[\x00-\x1f\x7f]/.test(rejected.message), JSON.stringify(rejected.message));
  assert.ok(rejected.message.length < 400, `${rejected.message.length} chars`);
  assert.deepEqual(await client.listJudges(), [{ id: "typesafe/jev [2J-1", api: "type safe" }]);
  assert.equal(evil.closed, true, "the gateway only ever listed judges: it is released again");
  const ok = new FakeGateway((p) =>
    p === "/v1/models"
      ? { status: 200, body: { data: [] } }
      : {
          status: 200,
          body: { model: "jev\x1b[1m", answers: { tier: { type: "choice", choice: "simple", confidence: 0.9 } } },
        },
  );
  const used = new SystemOneClient({ gateway: ok, now: Date.now });
  const c = await used.classify(buildState({ prompt: "hello there", historyMessages: 0, stateChars: 4000 }), cfg, {
    noCache: true,
  });
  assert.equal(c.model, "jev [1m", "the judge's model name is cleaned");
  await used.listJudges();
  assert.equal(ok.closed, false, "a gateway that is classifying stays up");
});
