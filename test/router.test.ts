import { test } from "bun:test";
import {
  FakeGateway,
  LOGGED_DECISION,
  LOGGED_OUTCOME,
  SAVED,
  cellW,
  cfgWith,
  defined,
  flush,
  key,
  mockHost,
  readLog,
  useSandbox,
} from "./helpers.ts";
import type { FakeContext } from "./helpers.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ChangeResult } from "../src/domain/config.ts";
import { getPath, validateConfig, warningText } from "../src/domain/config.ts";
import { readUserConfig } from "../src/infra/configfile.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { RouterCommands } from "../src/host/commands.ts";
import { registerAutorouter } from "../src/host/extension.ts";
import { Autorouter } from "../src/host/router.ts";
import { Subagents } from "../src/host/subagents.ts";
import { gatewayCommand } from "../src/infra/gateway.ts";
import { applyReward, emptyLearning, parseLearning } from "../src/domain/learning.ts";
import { renderStatusPlain } from "../src/view/statusview.ts";
import type { Row } from "../src/view/report.ts";
import { plainRows, renderRows, storedRows } from "../src/view/report.ts";
import { hash64, normalizeForHash } from "../src/domain/textutil.ts";

const box = useSandbox();
/** The `/router` commands of a router. */
const commands = (router: Autorouter<CatalogModel>) => new RouterCommands(router);

/** The rows of a command that answered with a report (some answer with a one-line notice instead). */
function rows(result: Row[] | string): Row[] {
  if (typeof result === "string") assert.fail(`expected a report, got the notice "${result}"`);
  return result;
}
/** Why a change was refused; "" when it was not. */
const refusal = (r: ChangeResult): string => (r.status === "refused" ? r.why : "");
const otherSession = (m: ReturnType<typeof mockHost>, id = "sess-2"): FakeContext => ({
  ...m.ctx,
  sessionManager: { getBranch: () => [], getSessionId: () => id },
});
test("integration: input routes to tier model + thinking; dedupes before_agent_start; logs decision", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  let choice = "complex";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d = await router.route("why does the scheduler deadlock under load?", m.ctx, "input:interactive");
  assert.equal(d?.action, "switch");
  assert.equal(
    d?.contextTokens,
    1200 + Math.ceil("why does the scheduler deadlock under load?".length / 4),
    "live usage + prompt estimate logged",
  );
  assert.equal(key(m.host.current), "cloud/top");
  assert.equal(m.host.thinking, "high");
  assert.match(m.host.status, /complex/);
  assert.equal(
    await router.route("why does the scheduler deadlock under load?", m.ctx, "before_agent_start"),
    undefined,
    "deduped",
  );
  assert.equal(await router.route("/model", m.ctx, "input"), undefined, "slash command skipped");

  // Clean turn end → small positive reward; manual override before next prompt → penalty.
  router.onAgentEnd();
  m.host.current = { provider: "p", id: "manual" };
  choice = "simple";
  const d2 = await router.route("rename foo to bar", m.ctx, "input");
  assert.equal(key(m.host.current), "local/qwen");
  assert.equal(m.host.thinking, "low", "off clamped to the local model's lowest effort");
  const log = readLog(box.stateDir);
  assert.deepEqual(
    log.outcomes.map((o) => [o.tier, o.reward, o.source]),
    [
      ["complex", 0.1, "turn_ok"],
      ["complex", -0.5, "override"],
    ],
  );
  assert.equal(log.decisions.length, 2);
  assert.equal(log.decisions[0]?.excerpt, undefined, "no prompt text logged by default");
  assert.equal(m.host.entries.length, 2);

  const fb = commands(router).feedback(false, "too weak");
  assert.match(plainRows(fb), /−1 for simple/);
  assert.equal(d2?.selectedTier, "simple");
});
test("integration: classifier failure keeps the current model; factory wires handlers + command", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => new Error("down"));
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d = await router.route("implement retries", m.ctx, "input");
  assert.equal(d?.action, "keep");
  assert.match(d.reason, /^unavailable:http/);
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(m.host.notifications.length, 1);

  registerAutorouter(m.pi, box.deps);
  assert.deepEqual(m.registered(), {
    events: [
      "session_start",
      "input",
      "before_agent_start",
      "before_subagent_spawn",
      "tool_call",
      "tool_result",
      "session_stop",
      "auto_retry_start",
      "retry_fallback_applied",
      "agent_end",
      "session_shutdown",
    ],
    commands: ["router"],
  });
  await m.command("router", "help");
  assert.match(JSON.stringify(m.host.messages.at(-1)), /backtest/);
  await m.command("router", "models");
  assert.match(JSON.stringify(m.host.messages.at(-1)), /cloud\/top[^"]*◈ complex/);
  await m.command("router", "config set routing.minConfidence 0.6");
  assert.equal(getPath(readUserConfig(box.configFile), "routing.minConfidence"), 0.6);
});
test("session switch while a classification is in flight: the old session's answer is dropped", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const logPath = path.join(box.stateDir, "decisions.jsonl");
  const before = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const release = Promise.withResolvers<void>();
  m.gateway.hold = release.promise;
  const inFlight = router.route("design the sharding scheme for the orders table", m.ctx, "input");
  await flush();
  assert.equal(m.gateway.calls.length, 1, "the judge is being asked");
  router.syncSession(otherSession(m)); // /new, resume or session switch
  release.resolve();
  assert.equal(await inFlight, undefined, "no decision for a session that is gone");
  assert.equal(m.host.setModelCalls.length, 0, "the new session's model was not switched");
  assert.equal(key(m.host.current), "p/start");
  assert.equal(commands(router).statusView(otherSession(m)).last, undefined, "no stale last decision");
  assert.equal(
    plainRows(commands(router).feedback(false)).includes("recorded"),
    false,
    "nothing of the old session to rate",
  );
  assert.equal(fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "", before, "nothing logged");
  // and the next prompt of the new session routes normally
  m.gateway.hold = undefined;
  const d = await router.route("design the replication scheme for the orders table", otherSession(m), "input");
  assert.equal(d?.action, "switch");
  assert.equal(d?.sessionId, "sess-2");
});
test("per-session switches reset with the session; /router bad only rates this session's decisions", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d1 = await router.route("design the sharding scheme for the orders table", m.ctx, "input");
  assert.ok(d1);
  await commands(router).command("off", m.ctx);
  await commands(router).command("dryrun on", m.ctx);
  assert.deepEqual([router.active, router.dry], [false, true]);
  const s2 = otherSession(m);
  router.syncSession(s2);
  assert.deepEqual([router.active, router.dry], [true, false], "/new starts from the configuration again");
  // the log still holds session 1's decision, but it is not session 2's to rate
  const rated = plainRows(commands(router).feedback(false));
  assert.match(rated, /no routing decision to rate yet/);
  assert.equal(router.learning.tiers.get("complex")?.n ?? 0, 0, "no penalty was recorded against session 1's decision");
  const d2 = await router.route("design the replication scheme for the orders table", s2, "input");
  assert.match(plainRows(commands(router).feedback(false)), new RegExp(`decision ${d2?.id}`));
  // config-level dry run is not touched by a session change
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { dryRun: true } }));
  router.reload();
  router.syncSession(otherSession(m, "sess-3"));
  assert.equal(router.dry, true);
});
test("skipped steers match whole lines and expire: a short steer does not swallow later prompts", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const route = (text: string) => router.route(text, m.ctx, "before_agent_start");
  router.syncSession(m.ctx); // as the input handler does before it marks a steer
  router.markSkipped("ok");
  assert.ok(
    await route("why does the token refresh deadlock under load?"),
    "'token' contains 'ok' but is not the line 'ok'",
  );
  assert.equal(
    await route("first note\r\n  OK  \r\nsecond note"),
    undefined,
    "the steer as one of the lines of a joined batch is consumed",
  );
  assert.ok(await route("another real prompt about the scheduler"), "consumed once");
  // multi-line steer: all its lines, in order
  router.markSkipped("step one\nstep two");
  assert.ok(await route("step two\nstep one"), "same lines in another order is a different message");
  assert.equal(await route("preface\n\nstep one\nstep two"), undefined);
  // entries expire
  router.markSkipped("remember to rerun the benchmarks", Date.now() - 11 * 60_000);
  assert.ok(await route("remember to rerun the benchmarks"), "a steer older than ten minutes is forgotten");
  router.markSkipped("");
  router.markSkipped("   \n ");
  assert.ok(await route("a prompt after empty steers"));
});
test("subagent mapping resolves tier names and role aliases", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      routing: { routeSubagents: { enabled: true, byAgentName: { explore: "simple" }, byRole: { task: "x/y" } } },
    }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const subagents = new Subagents(router);
  assert.equal((await subagents.model({ agent: "explore" }, m.ctx))?.model, "local/qwen");
  assert.equal((await subagents.model({ modelRole: "task" }, m.ctx))?.model, "x/y");
  assert.equal(await subagents.model({ agent: "other" }, m.ctx), undefined);
  assert.equal(m.gateway.calls.length, 0, "mappings never ask the judge");
});
test("before_subagent_spawn: the event omp emits (agent is the definition name) reaches byAgentName", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({ routing: { routeSubagents: { enabled: true, byAgentName: { explore: "simple" } } } }),
  );
  const m = mockHost(() => "simple");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  // The event as omp's structured-subagent dispatch builds it.
  const emitSpawn = (agent: string) =>
    m.emit("before_subagent_spawn", { type: "before_subagent_spawn", agent, invocationKind: "task", patterns: [] });
  assert.partialDeepStrictEqual(await emitSpawn("explore"), { model: "local/qwen" });
  assert.equal(await emitSpawn("other"), undefined);
});
test("tier operations: add, rename, move and delete rewrite the config and everything that names a tier", () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      routing: {
        defaultTier: "standard",
        routeSubagents: {
          enabled: true,
          byRole: { task: "standard", plan: "x/y" },
          byAgentName: { explore: "simple" },
        },
      },
    }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const names = () => router.cfg.tiers.map((x) => x.name);
  const file = () => readUserConfig(box.configFile);
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.saveLearning();

  assert.deepEqual(router.config.apply({ kind: "addTier", name: "huge" }), SAVED);
  assert.deepEqual(names(), ["simple", "standard", "complex", "huge"]);
  assert.equal(getPath(file(), "tiers.3.name"), "huge");
  assert.match(refusal(router.config.apply({ kind: "addTier", name: "HUGE" })), /already exists/);
  assert.match(refusal(router.config.apply({ kind: "addTier", name: "bad name" })), /start with a letter/);
  assert.match(refusal(router.config.apply({ kind: "renameTier", index: 0, name: "standard" })), /already exists/);
  assert.deepEqual(names(), ["simple", "standard", "complex", "huge"], "refusals change nothing");

  assert.deepEqual(router.config.apply({ kind: "renameTier", index: 1, name: "medium" }), SAVED);
  assert.deepEqual(names(), ["simple", "medium", "complex", "huge"]);
  assert.equal(router.cfg.routing.defaultTier, "medium");
  assert.deepEqual(
    router.cfg.routing.routeSubagents.byRole,
    new Map([
      ["task", "medium"],
      ["plan", "x/y"],
    ]),
  );
  assert.equal(router.learning.tiers.get("medium")?.n, 4, "learned stats follow the rename");
  assert.equal(router.learning.tiers.get("standard"), undefined);

  router.config.apply({ kind: "moveTier", index: 3, dir: -1 });
  assert.deepEqual(names(), ["simple", "medium", "huge", "complex"]);
  assert.deepEqual(
    router.config.apply({ kind: "moveTier", index: 3, dir: 1 }),
    { status: "unchanged" },
    "moving past the end is a no-op",
  );
  assert.deepEqual(names(), ["simple", "medium", "huge", "complex"]);

  assert.deepEqual(router.config.apply({ kind: "deleteTier", index: 1 }), SAVED);
  assert.deepEqual(names(), ["simple", "huge", "complex"]);
  assert.equal(router.cfg.routing.defaultTier, "huge", "default tier moves to the neighbour that took its place");
  assert.deepEqual(
    router.cfg.routing.routeSubagents.byRole,
    new Map([
      ["task", "huge"],
      ["plan", "x/y"],
    ]),
  );
  assert.equal(router.learning.tiers.get("medium"), undefined);
  router.config.apply({ kind: "deleteTier", index: 0 });
  assert.match(refusal(router.config.apply({ kind: "deleteTier", index: 0 })), /at least 2 tiers/);
  assert.equal(names().length, 2);
});
test("undo: restores the config file, tier names, default tier and learned stats, newest change first", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { defaultTier: "standard", minConfidence: 0.6 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const file = () => readUserConfig(box.configFile);
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.saveLearning();
  assert.equal(router.config.undo(), undefined, "no history outside the editor");
  router.config.apply({ kind: "set", path: "routing.minConfidence", value: 0.9 });
  assert.equal(router.config.undoDepth(), 0, "changes outside the editor are not recorded");
  router.config.beginHistory();
  router.config.apply({ kind: "set", path: "routing.minConfidence", value: 0.7 });
  router.config.apply({ kind: "renameTier", index: 1, name: "medium" });
  router.config.apply({ kind: "deleteTier", index: 0 });
  assert.match(refusal(router.config.apply({ kind: "deleteTier", index: 0 })), /at least 2/);
  assert.equal(router.config.undoDepth(), 3, "refused changes are not recorded");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["medium", "complex"],
  );
  assert.equal(router.config.undo(), "delete tier simple");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "medium", "complex"],
  );
  assert.equal(router.config.undo(), "rename standard → medium");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
  );
  assert.equal(router.cfg.routing.defaultTier, "standard");
  assert.equal(router.learning.tiers.get("standard")?.n, 4, "learned stats are back under the old name");
  assert.equal(router.learning.tiers.get("medium"), undefined);
  assert.equal(router.config.undo(), "routing.minConfidence = 0.7");
  assert.equal(getPath(file(), "routing.minConfidence"), 0.9);
  assert.equal(router.config.undo(), undefined, "nothing left to undo");
  router.config.endHistory();
});
test("handlers never throw: a broken config still registers /router, and a hostile context is contained", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: null, circuitBreaker: { failureThreshold: 1 } }));
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await m.command("router", "status");
  assert.match(
    JSON.stringify(m.host.messages.at(-1)),
    /routing: expected an object, using defaults/,
    "the report names the problem",
  );
  // Route one prompt so a retry/fallback has a routed model to blame; opening the circuit notifies through ctx.
  await m.emit("input", { text: "why does the scheduler deadlock under heavy load?", source: "interactive" });
  assert.equal(key(m.host.current), "cloud/top");
  const hostile = new Proxy(m.ctx, {
    get(target, prop) {
      if (prop === "agent") return { kind: "main", name: "main" };
      if (prop === "models") return Reflect.get(target, prop);
      throw new Error(`ctx.${String(prop)} exploded`);
    },
  });
  const deliveries: Array<[string, () => unknown]> = [
    ["retry_fallback_applied", () => m.emit("retry_fallback_applied", {}, hostile)],
    ["auto_retry_start", () => m.emit("auto_retry_start", {}, hostile)],
    ["agent_end", () => m.emit("agent_end", { messages: [] }, hostile)],
    ["session_start", () => m.emit("session_start", {}, hostile)],
    [
      "input",
      () => m.emit("input", { text: "another prompt that needs routing please", source: "interactive" }, hostile),
    ],
    [
      "before_agent_start",
      () => m.emit("before_agent_start", { prompt: "yet another prompt that needs routing" }, hostile),
    ],
    ["before_subagent_spawn", () => m.emit("before_subagent_spawn", { agent: "x" }, hostile)],
    ["session_shutdown", () => m.emit("session_shutdown", {}, hostile)],
  ];
  for (const [name, deliver] of deliveries)
    await assert.doesNotReject(() => Promise.resolve(deliver()), `${name} leaked an exception`);
  await assert.doesNotReject(() => Promise.resolve(m.command("router", "status", hostile)));
});
test("host handlers: a failure is logged under the event's name; none throws and none is silent", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const broken = new Proxy(m.ctx, {
    get() {
      throw new Error("ctx exploded");
    },
  });
  const deliveries: Array<[string, () => unknown]> = [
    ["session_start", () => m.emit("session_start", {}, broken)],
    ["input", () => m.emit("input", { text: "a prompt that needs routing", source: "interactive" }, broken)],
    ["before_agent_start", () => m.emit("before_agent_start", { prompt: "another prompt that needs routing" }, broken)],
    ["auto_retry_start", () => m.emit("auto_retry_start", {}, broken)],
    ["retry_fallback_applied", () => m.emit("retry_fallback_applied", {}, broken)],
    ["agent_end", () => m.emit("agent_end", { messages: [] }, broken)],
  ];
  for (const [name, deliver] of deliveries) {
    assert.equal(await deliver(), undefined, `${name} answers undefined`);
    assert.ok(
      m.host.logs.includes(`error autorouter ${name}: ctx exploded`),
      `${name} logged its failure: ${m.host.logs.join(" | ")}`,
    );
  }
});
test("learning state that is not valid JSON is kept aside and reported, never overwritten in silence", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  const file = path.join(box.stateDir, "learning.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  fs.writeFileSync(file, '{"v":1,"tiers":{"simple":{"bias":0.4');
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  assert.ok(
    router.warnings.some((w) => /learning state unreadable \(learning\.json is not valid JSON/.test(w)),
    router.warnings.join(" | "),
  );
  assert.equal(
    fs.readFileSync(`${file}.corrupt`, "utf8"),
    '{"v":1,"tiers":{"simple":{"bias":0.4',
    "the damaged file is kept",
  );
  assert.equal(fs.existsSync(file), false);
  // The next update starts from a clean state and is saved.
  router.reward({ id: "d1", tier: "simple", reward: -1, source: "explicit" });
  assert.equal(parseLearning(JSON.parse(fs.readFileSync(file, "utf8"))).tiers.get("simple")!.n, 1);
  fs.rmSync(`${file}.corrupt`);
  if (before === undefined) fs.rmSync(file);
  else fs.writeFileSync(file, before);
});
test("/router config set: seeds tiers from the effective ones, refuses changes that would discard a section", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const file = () => readUserConfig(box.configFile);
  const out = plainRows(commands(router).configCommand(["set", "tiers.0.thinking", "high"]));
  assert.match(out, /tiers\.0\.thinking = "high"/);
  assert.deepEqual(
    [getPath(file(), "tiers.2.name"), getPath(file(), "tiers.3")],
    ["complex", undefined],
    "all three tiers were written, not a list holding one field",
  );
  assert.equal(getPath(file(), "tiers.0.thinking"), "high");
  assert.equal(router.cfg.tiers[0]?.thinking, "high");
  assert.equal(router.cfg.tiers[1]?.name, "standard", "the other tiers are untouched");
  const before = fs.readFileSync(box.configFile, "utf8");
  for (const bad of [
    ["set", "tiers", "5"],
    ["set", "tiers", '["x"]'],
    ["set", "routing", "null"],
    ["set", "tiers.1.name", "constructor"],
    ["set", "tiers.1.name", "simple"],
    ["set", "tiers.1.name", "9 lives"],
    ["set", "tiers.1.model", "[]"],
  ]) {
    const refused = plainRows(commands(router).configCommand(bad));
    assert.match(refused, /not saved: /, `${bad.join(" ")} → ${refused}`);
    assert.doesNotMatch(refused, / = /, "a refused change is not reported as made");
    assert.equal(fs.readFileSync(box.configFile, "utf8"), before, `${bad.join(" ")} must not touch the file`);
  }
  // A value that is only adjusted is saved, and the adjustment is reported.
  const clamped = plainRows(commands(router).configCommand(["set", "routing.minConfidence", "7"]));
  assert.match(clamped, /routing\.minConfidence = 1\n/);
  assert.match(clamped, /! routing\.minConfidence: 7 out of range \[0, 1\], clamped to 1/);
  commands(router).configCommand(["unset", "routing.minConfidence"]);
  // removing a tier by path is fine down to two tiers; below that the file would stop meaning what it says
  assert.match(plainRows(commands(router).configCommand(["unset", "tiers.2"])), /tiers\.2 reset to default/);
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard"],
  );
  const two = fs.readFileSync(box.configFile, "utf8");
  assert.match(
    plainRows(commands(router).configCommand(["unset", "tiers.1"])),
    /not saved: tiers: need at least 2 valid tiers/,
  );
  assert.equal(fs.readFileSync(box.configFile, "utf8"), two);
});
test("decisions carry a keyed prompt hash and the log is rotated by logging.maxBytes", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ logging: { maxBytes: 100_000 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  assert.equal(router.cfg.logging.maxBytes, 100_000);
  const text = "rename the variable foo to bar in the config loader";
  const d = await router.route(text, m.ctx, "input");
  assert.equal(d?.promptHash, router.store.keyedHash(normalizeForHash(text)));
  assert.notEqual(d?.promptHash, hash64(normalizeForHash(text)));
  const { warnings } = validateConfig({ logging: { maxBytes: 5 } });
  assert.ok(warnings.some((w) => /logging\.maxBytes: 5 out of range/.test(warningText(w))));
});
test("skip patterns: compiled once, matched against the start of the prompt, exponential shapes refused", () => {
  const { config, warnings } = validateConfig({
    routing: { skipPatterns: ["^wip:", "(a+)+$", "(.*)*x", "(\\d+){2,}", "(ab)+c", "[unclosed"] },
  });
  assert.deepEqual(config.routing.skipPatterns, ["^wip:", "(ab)+c"]);
  assert.equal(warnings.filter((w) => /can take exponential time/.test(warningText(w))).length, 3);
  assert.equal(warnings.filter((w) => /invalid regex/.test(warningText(w))).length, 1);
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { skipPatterns: ["^wip:", "needle"] } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  assert.equal(router.skipReason("wip: half done thought about the parser"), "skipPattern");
  assert.equal(router.skipReason("a normal prompt about the parser"), undefined);
  assert.equal(
    router.skipReason(`${"x".repeat(50_000)} needle`),
    undefined,
    "only the start of a very long prompt is matched",
  );
  assert.equal(router.skipReason(`needle ${"x".repeat(50_000)}`), "skipPattern");
  const started = performance.now();
  for (let i = 0; i < 200; i++) router.skipReason("another ordinary prompt about the scheduler");
  assert.ok(performance.now() - started < 500, "no per-prompt recompilation cost");
});
test("stored report rows: well-formed ones are drawn, anything else falls back instead of throwing", () => {
  const good = [
    [
      { t: "a", c: "accent" },
      { t: "─", fill: true },
    ],
    [],
  ];
  assert.deepEqual(storedRows(good), good);
  assert.deepEqual(
    storedRows([[{ t: "x", c: 5, extra: 1, fill: "yes" }]]),
    [[{ t: "x" }]],
    "unknown or mistyped fields are dropped",
  );
  for (const bad of [undefined, null, "rows", {}, [1], [[null]], [[{ c: "accent" }]], [[{ t: 5 }]], [["text"]]])
    assert.equal(storedRows(bad), undefined, JSON.stringify(bad));
  const m = mockHost(() => "simple");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const draw = (rows: unknown) => m.draw("omp-autorouter.report", { details: { rows } }, 10);
  assert.equal(draw("garbage"), undefined);
  assert.equal(draw([[{ t: 5 }]]), undefined);
  assert.deepEqual(draw(good), [" a────────", " "]);
});
test("circuit breaker: retries on the router's model open the circuit; routing then avoids it; manual switches are not blamed", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d1 = await router.route("rename the variable foo to bar in utils", m.ctx, "input");
  assert.equal(d1?.targetModelId, "local/qwen");
  assert.deepEqual(d1?.tried, ["auto"]);
  const outcomesLog = () =>
    fs
      .readFileSync(path.join(box.stateDir, "decisions.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"kind":"outcome"') && l.includes('"auto_retry"')).length;
  const retriesBefore = outcomesLog();
  router.onRetry("someone/else", m.ctx); // the session is no longer on the router's pick: not its failure
  assert.equal(router.breaker.state("local/qwen"), "closed");
  assert.equal(outcomesLog(), retriesBefore, "and the routed tier is not charged for it either");
  router.onRetry("local/qwen", m.ctx);
  assert.equal(router.breaker.snapshot()[0]?.failures, 1);
  assert.equal(outcomesLog(), retriesBefore + 1, "the retry of the router's own pick is logged (stats only)");
  router.onRetry("local/qwen", m.ctx);
  assert.equal(router.breaker.snapshot()[0]?.failures, 1, "one failure per routed turn");
  await router.route("rename the variable bar to baz in helpers", m.ctx, "input");
  router.onFallback(m.ctx, { from: "some/other-model" });
  assert.equal(
    router.breaker.state("local/qwen"),
    "closed",
    "a fallback away from a different model is not the router's failure",
  );
  router.onFallback(m.ctx, {});
  assert.equal(router.breaker.state("local/qwen"), "closed", "nor is one that does not say what failed");
  router.onFallback(m.ctx, { from: "local/qwen:high" });
  assert.equal(router.breaker.state("local/qwen"), "open", "second failing turn opens the circuit");
  assert.ok(
    m.host.notifications.some((n) => /circuit open for local\/qwen \(provider fallback\)/.test(n)),
    m.host.notifications.join("|"),
  );
  const d3 = await router.route("rename the variable baz to qux in config", m.ctx, "input");
  assert.notEqual(d3?.targetModelId, "local/qwen");
  assert.ok(d3?.targetModelId, "still routed, to the nearest model");
  assert.deepEqual(d3?.circuit, ["local/qwen"]);
  assert.match(d3?.tried?.[0] ?? "", /auto/);
  // a clean turn on the model it was moved to clears an earlier, below-threshold failure there; reset closes the open one
  const alt = d3?.targetModelId ?? "";
  router.breaker.failure(alt, "an earlier hiccup");
  assert.deepEqual(
    router.breaker
      .snapshot()
      .filter((x) => x.key === alt)
      .map((x) => [x.state, x.failures]),
    [["closed", 1]],
  );
  router.onAgentEnd([{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }], alt, m.ctx);
  assert.equal(
    router.breaker.snapshot().some((x) => x.key === alt),
    false,
    "the clean turn made the model forget its failure",
  );
  assert.match(plainRows(commands(router).breakerView([])), /✗ local\/qwen\s+open, trial in/);
  assert.match(plainRows(commands(router).breakerView(["reset"])), /1 circuit closed/);
  assert.equal(router.breaker.blocked().size, 0);
  assert.match(plainRows(commands(router).breakerView(["reset", "nope/model"])), /no failures on record/);
});
test("circuit breaker: a turn that ends in an error is a failure, never a clean turn", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ circuitBreaker: { failureThreshold: 2 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const turn = async (prompt: string, stopReason: string | undefined, current = "local/qwen") => {
    await router.route(prompt, m.ctx, "input");
    const before = router.learning.tiers.get("simple")?.n ?? 0;
    router.onAgentEnd(
      stopReason
        ? [
            { role: "user", content: "x" },
            { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason },
          ]
        : [],
      current,
      m.ctx,
    );
    return (router.learning.tiers.get("simple")?.n ?? 0) - before;
  };
  assert.equal(await turn("rename the variable foo to bar in utils", "error"), 0, "no turn_ok for an errored turn");
  assert.deepEqual(
    router.breaker.snapshot().map((s) => [s.key, s.failures, s.lastFailure]),
    [["local/qwen", 1, "turn ended in an error"]],
  );
  assert.equal(
    await turn("rename the variable bar to baz in helpers", "aborted"),
    1,
    "a user abort is a normal end of turn",
  );
  assert.equal(await turn("rename the variable baz to qux in config", "length"), 1, "a length cut-off is not an error");
  assert.equal(router.breaker.state("local/qwen"), "closed", "a clean turn cleared the earlier failure");
  assert.equal(await turn("rename the variable qux to foo in tests", "error", "someone/else"), 0);
  assert.equal(router.breaker.state("local/qwen"), "closed", "after a manual /model the error is not the router's");
  await turn("rename the variable foo to bar in docs", "error");
  await turn("rename the variable bar to baz in notes", "error");
  assert.equal(router.breaker.state("local/qwen"), "open", "two errored turns in a row open the circuit");
  assert.equal(
    await turn("rename the variable baz to qux in scripts", undefined),
    1,
    "a turn with no assistant message at all counts as clean, as before",
  );
});
test("circuit breaker: a refused switch counts as a failure; a clean turn clears the streak", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ circuitBreaker: { failureThreshold: 3 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const real = m.pi.setModel;
  m.pi.setModel = () => Promise.resolve(false);
  const d = await router.route("fix the typo in the readme heading", m.ctx, "input");
  assert.equal(d?.reason, "setModel_refused");
  assert.equal(router.breaker.snapshot()[0]?.lastFailure, "switch refused");
  m.pi.setModel = real;
  await router.route("fix the other typo in the readme body", m.ctx, "input");
  router.onAgentEnd();
  assert.deepEqual(router.breaker.snapshot(), [], "success closes the circuit and forgets the failures");
});
test("the decision log never holds a credential: not in a feedback note, not in a failed switch's error", async () => {
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  m.pi.setModel = () => Promise.reject(new Error("401 for key sk-abcdefghijklmnopqrstuvwx1234"));
  const d = await router.route("fix the typo in the readme heading", m.ctx, "input");
  assert.match(d?.reason ?? "", /^setModel_failed:401 for key /);
  assert.doesNotMatch(d?.reason ?? "", /sk-abcdefgh/);
  m.pi.setModel = () => Promise.resolve(true);
  await router.route("fix the other typo in the readme body", m.ctx, "input");
  commands(router).feedback(false, "wrong tier, my password=hunter2hunter2 was in the prompt");
  const raw = fs.readFileSync(path.join(box.stateDir, "decisions.jsonl"), "utf8");
  assert.doesNotMatch(raw, /sk-abcdefgh|hunter2hunter2/);
  const note = readLog(box.stateDir).outcomes.find((o) => o.source === "explicit")?.note ?? "";
  assert.match(note, /^wrong tier, my password=/, "the rest of the note is kept");
  // Redacted before it is cut: a cut that lands inside a token must not leave the start of it behind.
  commands(router).feedback(true, `${"a ".repeat(245)}key=sk-abcdefghijklmnopqrstuvwx1234 end`);
  const long =
    readLog(box.stateDir)
      .outcomes.filter((o) => o.source === "explicit")
      .at(-1)?.note ?? "";
  assert.doesNotMatch(long, /sk-/);
  assert.ok(long.length <= 500);
});
test("the router takes its clock, randomness, config file and state directory from what it is given", async () => {
  const dir = fs.mkdtempSync(path.join(box.dir, "deps-"));
  const configFile = path.join(dir, "my-config.json");
  const stateDir = path.join(dir, "my-state");
  fs.writeFileSync(configFile, JSON.stringify({ learning: { exploreRate: 0.5, minSamples: 0 } }));
  // The environment points somewhere else, and says something else.
  fs.writeFileSync(box.configFile, JSON.stringify({ enabled: false }));
  const m = mockHost(() => "standard");
  let clock = 42_000;
  const router = new Autorouter(m.pi, {
    ...box.deps,
    gateway: m.gateway,
    now: () => clock,
    random: () => 0.25,
    configFile,
    stateDir,
  });
  assert.equal(router.cfg.enabled, true, "the given config file is the one that is read");
  const d = await router.route("add a retry to the upload helper", m.ctx, "input");
  assert.equal(d?.ts, 42_000);
  assert.equal(d?.id, "weo-9", "the id is made from the given clock and randomness");
  assert.deepEqual([d?.reason, d?.selectedTier], ["explore", "simple"], "exploration draws from the given randomness");
  const logged = fs.readFileSync(path.join(stateDir, "decisions.jsonl"), "utf8");
  assert.ok(logged.includes('"id":"weo-9"'), "the decision is logged in the given state directory");
  // An outcome is stamped with the clock as it is when it happens.
  clock = 43_500;
  assert.equal(router.reward({ id: "weo-9", tier: "simple", reward: 1, source: "explicit" }).ts, 43_500);
  assert.equal(router.learning.updatedAt, 43_500);
  // A config edit goes to the given file, and the path shown is that file.
  assert.match(
    plainRows(commands(router).configCommand(["set", "routing.notify", "true"])),
    new RegExp(`file\\s+${configFile}`),
  );
  assert.deepEqual(readUserConfig(configFile).routing, { notify: true });
  assert.deepEqual(readUserConfig(box.configFile), { enabled: false });
});
test("dry run: classifies and logs, never switches, learns nothing; the session toggle overrides the config", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { dryRun: true, notify: true } }));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d = await router.route("why does the scheduler deadlock under load, dry?", m.ctx, "input");
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(key(m.host.current), "p/start");
  assert.equal(m.host.thinking, "medium");
  assert.deepEqual(
    [d?.dryRun, d?.wouldSwitch, d?.action, d?.selectedTier, d?.targetModelId, d?.thinking],
    [true, true, "keep", "complex", "cloud/top", "high"],
  );
  assert.match(m.host.status, /complex.* dry/);
  assert.ok(
    m.host.notifications.some((n) => /dry run.*would switch → cloud\/top high/.test(n)),
    m.host.notifications.join("|"),
  );
  router.onAgentEnd();
  assert.equal(router.learning.tiers.size, 0, "no turn_ok outcome for a turn that was not routed");
  assert.match(plainRows(commands(router).feedback(true)), /was a dry run/);
  assert.match(renderStatusPlain(commands(router).statusView(m.ctx)), /dry run/);
  assert.match(plainRows(commands(router).logView(1)), /⊘ would → cloud\/top/);
  const toggled = plainRows(rows(await commands(router).command("dryrun off", m.ctx)));
  assert.match(toggled, /dry run off/);
  const live = await router.route("why does the scheduler deadlock under load, live?", m.ctx, "input");
  assert.equal(live?.action, "switch");
  assert.equal(key(m.host.current), "cloud/top");
  assert.equal(live?.dryRun, undefined);
  assert.match(plainRows(rows(await commands(router).command("dryrun on", m.ctx))), /dry run on/);
  assert.match(plainRows(rows(await commands(router).command("dryrun maybe", m.ctx))), /usage/);
  // nothing would change when the session is already on the target
  const same = await router.route("why does the scheduler deadlock under load, again?", m.ctx, "input");
  assert.deepEqual([same?.dryRun, same?.wouldSwitch], [true, false]);
});
test("/router explain: one decision in full, in the style of the other reports", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  let choice = "complex";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const d = await router.route("explain this decision for me please", m.ctx, "input:interactive");
  commands(router).feedback(false, "too slow");
  const text = plainRows(rows(await commands(router).command("explain", m.ctx)));
  for (const section of ["Classification", "Learning", "Policy", "Resolution", "Outcome"])
    assert.match(text, new RegExp(`── ${section} `));
  assert.ok(text.includes(`◈ decision  ${d?.id}`));
  assert.match(text, /judge\s+jev\s+·\s+\d+ms/);
  assert.match(text, /◈ complex\s+█+░*\s+0\.900\s+◀ judge/);
  assert.match(text, /because\s+confident enough: routed to complex/);
  assert.match(text, /✓ auto\s+picked/);
  assert.match(text, /result\s+→ switched to cloud\/top\s+·\s+thinking high/);
  assert.match(text, /−1\.00\s+explicit\s+too slow/);
  // by (partial) id, as shown by /router log; unknown and ambiguous ids say so
  const part = (d?.id ?? "").slice(-6);
  assert.match(
    plainRows(rows(await commands(router).command(`explain ${part}`, m.ctx))),
    new RegExp(`decision  ${d?.id}`),
  );
  assert.match(plainRows(rows(await commands(router).command("explain zzzz-nope", m.ctx))), /no decision matches/);
  assert.match(plainRows(commands(router).logView(5)), new RegExp(`${d?.id}`));
  // below the gate, unresolved and dry decisions explain themselves
  choice = "simple";
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { minConfidence: 0.95, dryRun: true } }));
  router.reload();
  await router.route("explain the uncertain dry one please", m.ctx, "input");
  const dry = plainRows(rows(await commands(router).command("explain", m.ctx)));
  assert.match(dry, /dry run/);
  assert.match(dry, /because\s+below the gate \(confidence 0\.90, needs ≥ 0\.95\): used the default tier standard/);
  assert.match(dry, /⊘ would switch to/);
  assert.match(dry, /nothing was routed, so there is no outcome/);
  // every id holds a "-": with two decisions logged that is not enough to pick one
  assert.match(plainRows(rows(await commands(router).command("explain -", m.ctx))), /"-" matches 2 decisions/);
  // widths
  const tag = { fg: (t: string, s: string) => `<${t}>${s}</>` };
  for (const w of [24, 60])
    for (const r of renderRows(commands(router).explainView(), tag, w))
      assert.ok(cellW(r) <= w, `explain row too wide at ${w}`);
  assert.match(renderRows(commands(router).explainView(), tag, 100).join("\n"), /<warning> {2}· {2}dry run<\/>/);
});
test("prompt excerpts are redacted in the decision log and kept out of the session entry; the default gateway command is the omp binary", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ logging: { promptExcerpts: true, excerptChars: 300 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await router.route(
    "rename foo to bar, DB_PASSWORD=hunter2hunter2 and Authorization: Bearer abc.def.ghi.jkl",
    m.ctx,
    "input",
  );
  const logged = fs.readFileSync(path.join(box.stateDir, "decisions.jsonl"), "utf8");
  assert.match(
    logged,
    /"excerpt":"rename foo to bar, DB_PASSWORD=\[redacted\] and Authorization: Bearer \[redacted\]"/,
  );
  assert.ok(!logged.includes("hunter2hunter2") && !logged.includes("abc.def.ghi"));
  assert.ok(
    m.host.entries.length === 1 && !JSON.stringify(m.host.entries[0]).includes("excerpt"),
    "the session entry carries no prompt text",
  );
  const cmd = gatewayCommand({}).command;
  assert.deepEqual(cmd.slice(1), ["auth-gateway", "stdio"]);
  assert.ok(cmd[0] === process.execPath || cmd[0] === "omp");
});
test("OMP_AUTOROUTER_GATEWAY replaces the gateway command; a value that is not a command is reported and not used", () => {
  assert.deepEqual(gatewayCommand({ OMP_AUTOROUTER_GATEWAY: '["bun", "scripts/fake-judge.ts"]' }), {
    command: ["bun", "scripts/fake-judge.ts"],
  });
  for (const bad of ["bun scripts/fake-judge.ts", "[]", '["bun", 5]', '{"cmd":"bun"}']) {
    const { command, problem } = gatewayCommand({ OMP_AUTOROUTER_GATEWAY: bad });
    assert.deepEqual(command.slice(1), ["auth-gateway", "stdio"], bad);
    assert.match(problem ?? "", /not a JSON array of strings/, bad);
  }
  // The router says so where its other configuration problems are shown.
  const router = new Autorouter(mockHost(() => "simple").pi, {
    ...box.deps,
    env: { OMP_AUTOROUTER_GATEWAY: "not json" },
  });
  assert.ok(router.warnings.some((w) => w.includes("OMP_AUTOROUTER_GATEWAY")));
});
test("circuit breaker at the router level: after the cooldown the next switch is a trial that closes or reopens the circuit", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ circuitBreaker: { failureThreshold: 1, cooldownMs: 10_000 } }));
  const m = mockHost(() => "simple");
  let clock = 1_000_000;
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway, now: () => clock });
  const route = (p: string) => router.route(p, m.ctx, "input");
  assert.equal((await route("rename the variable foo to bar in utils"))?.targetModelId, "local/qwen");
  router.onRetry("local/qwen", m.ctx); // one failure opens it (threshold 1)
  assert.equal(router.breaker.state("local/qwen"), "open");
  const away = await route("rename the variable bar to baz in helpers");
  assert.notEqual(away?.targetModelId, "local/qwen", "routed around the open circuit");
  clock += 10_000; // cooldown over: half-open
  assert.equal(router.breaker.state("local/qwen"), "half-open");
  const trial = await route("rename the variable baz to qux in config");
  assert.equal(trial?.targetModelId, "local/qwen", "the trial goes back to the model");
  router.onRetry("local/qwen", m.ctx); // the trial fails
  assert.equal(router.breaker.state("local/qwen"), "open", "a failed trial reopens the circuit with a fresh cooldown");
  clock += 9_999;
  assert.equal(router.breaker.state("local/qwen"), "open");
  clock += 1;
  const second = await route("rename the variable qux to foo in tests");
  assert.equal(second?.targetModelId, "local/qwen");
  router.onAgentEnd(
    [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
    "local/qwen",
    m.ctx,
  );
  assert.equal(router.breaker.snapshot().length, 0, "a clean trial turn closes the circuit and forgets the failures");
  assert.equal((await route("rename the variable foo to bar in docs"))?.targetModelId, "local/qwen");
});
test("judge scoring (opt-in): verdicts become rewards; insufficient shifts bias up a tier, adequate only decays the gate", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({ learning: { judgeScoring: true, minSamples: 0, lr: 0.5, autoPositiveWeight: 0 } }),
  );
  const verdicts = ["insufficient", "adequate"];
  const gw = new FakeGateway((_p, body) => {
    const b = body as {
      questions: Record<string, unknown>;
      state: { current_task: string; recent_messages: Array<{ content: string }> };
    };
    assert.ok(b.questions.verdict && !b.questions.tier);
    const answer = defined(b.state.recent_messages[0], "the answer message");
    assert.match(answer.content, /the answer/);
    assert.ok(!answer.content.includes("AKIAABCDEFGHIJKLMNOP"), "the answer is redacted before the judge sees it");
    assert.ok(!b.state.current_task.includes("sk-abcdefghijklmnopqrstuv"), "prompt redacted");
    return {
      status: 200,
      body: { model: "jev", answers: { verdict: { type: "choice", choice: verdicts.shift(), confidence: 0.9 } } },
    };
  });
  const m = mockHost(() => "complex");
  // Classification uses the mock host's gateway; verdicts come from `gw` (same client, so route through one gateway).
  const router = new Autorouter(m.pi, {
    ...box.deps,
    gateway: {
      request: (path, body) =>
        ((body as { questions: Record<string, unknown> }).questions.verdict ? gw : m.gateway).request(path, body),
      close: () => {},
    },
  });
  const answer = [
    { role: "user", content: "x" },
    { role: "assistant", content: [{ type: "text", text: "the answer, using key AKIAABCDEFGHIJKLMNOP" }] },
  ];
  await router.route("design the sharding scheme sk-abcdefghijklmnopqrstuv", m.ctx, "input");
  const p1 = (router as unknown as { pending: never }).pending;
  router.onAgentEnd(answer); // fire-and-forget scoring starts here
  await flush();
  void p1;
  await router.route("design the replication scheme", m.ctx, "input");
  const p2 = (router as unknown as { pending: never }).pending;
  await router.judgeTurn(p2, answer);
  const outs = readLog(box.stateDir).outcomes;
  assert.deepEqual(
    outs.filter((o) => o.source !== "turn_ok").map((o) => [o.source, o.reward]),
    [
      ["judge_insufficient", -0.5],
      ["judge_ok", 0.1],
    ],
  );
  assert.equal(router.learning.tiers.get("complex")!.negative, 1, "negative verdict recorded");
  assert.equal(
    router.learning.tiers.get("complex")!.bias,
    0,
    "insufficient on the top tier has no tier above to shift to",
  );
  const before = structuredClone(router.learning.tiers.get("complex")!);
  verdicts.push("adequate");
  await router.judgeTurn(p2, answer);
  assert.equal(router.learning.tiers.get("complex")!.bias, before.bias, "adequate never moves bias");
  // The same verdicts on a middle tier, where bias can move: directional, and adequate only lowers a gate.
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.2, gateLr: 0.1, judgeWeight: 0.5 } });
  const s = emptyLearning();
  applyReward(s, cfg, { tier: "standard", reward: -1, source: "explicit", ts: 0 }); // raises the standard gate
  const gate = s.tiers.get("standard")!.gate;
  const bias = s.tiers.get("standard")!.bias;
  assert.ok(gate > 0);
  applyReward(s, cfg, { tier: "standard", reward: 0.1, source: "judge_ok", ts: 0 });
  assert.equal(s.tiers.get("standard")!.bias, bias, "adequate leaves bias alone on a tier where it could move");
  assert.ok(s.tiers.get("standard")!.gate < gate, "and lowers the gate");
  assert.equal(
    Math.round((gate - s.tiers.get("standard")!.gate) * 1e9) / 1e9,
    Math.round(((cfg.learning.gateLr * 0.1) / 2) * 1e9) / 1e9,
  );
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_insufficient", ts: 0 });
  assert.ok(
    s.tiers.get("standard")!.bias < bias && s.tiers.get("complex")!.bias > 0,
    "insufficient moves bias from standard up to complex",
  );
  const gateAfter = s.tiers.get("standard")!.gate;
  applyReward(s, cfg, { tier: "standard", reward: -0.5, source: "judge_overkill", ts: 0 });
  assert.ok(s.tiers.get("simple")!.bias > 0, "overkill moves bias down to simple");
  assert.equal(s.tiers.get("standard")!.gate, gateAfter, "verdicts never raise a gate");
});
test("judge scoring is off by default: no judge call", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await router.route("design the sharding scheme", m.ctx, "input");
  router.onAgentEnd([{ role: "assistant", content: "ok" }]);
  await flush();
  const asked = m.gateway.calls.map((c) => Object.keys((c.body as { questions: object }).questions)[0]);
  assert.deepEqual(asked, ["tier"], "only the routing classification; no verdict request");
});
test("a decision log with lines from elsewhere: the reports and the rebuild use the lines that fit", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  const router = new Autorouter(mockHost(() => "simple").pi, {
    ...box.deps,
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  fs.mkdirSync(box.stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(box.stateDir, "decisions.jsonl"),
    [
      LOGGED_DECISION,
      { ...LOGGED_DECISION, id: "v2-format", v: 2, shape: "different" },
      { ...LOGGED_DECISION, id: "no-confidence", confidence: "high" },
      LOGGED_OUTCOME,
      { ...LOGGED_OUTCOME, reward: "very bad" },
      { ...LOGGED_OUTCOME, source: "teleport" },
      { kind: "outcome" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  const log = plainRows(commands(router).logView(10));
  assert.match(log, /Recent decisions \(1\)/);
  assert.match(log, /mabc-1/);
  assert.doesNotMatch(log, /v2-format|no-confidence/);
  assert.match(plainRows(commands(router).learnCommand(["rebuild"])), /rebuilt from 1 outcomes/);
  assert.deepEqual([router.learning.tiers.get("simple")!.n, router.learning.tiers.get("simple")!.negative], [1, 1]);
  assert.match(plainRows(commands(router).explainView("mabc")), /mabc-1/);
});
test("log view: shows the last n decisions however many outcome records follow each", () => {
  const router = new Autorouter(mockHost(() => "simple").pi, {
    ...box.deps,
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  fs.mkdirSync(box.stateDir, { recursive: true });
  const lines: object[] = [];
  for (let i = 0; i < 30; i++) {
    lines.push({ ...LOGGED_DECISION, id: `d${i}-x`, ts: LOGGED_DECISION.ts + i });
    for (let k = 0; k < 4; k++) lines.push({ ...LOGGED_OUTCOME, id: `d${i}-x`, ts: LOGGED_OUTCOME.ts + i, reward: 1 });
  }
  fs.writeFileSync(path.join(box.stateDir, "decisions.jsonl"), lines.map((r) => JSON.stringify(r)).join("\n"));
  const log = plainRows(commands(router).logView(10));
  assert.match(log, /Recent decisions \(10\)/);
  assert.match(log, /d29-x/);
  assert.match(log, /d20-x/);
  assert.doesNotMatch(log, /d19-x/);
  assert.match(plainRows(commands(router).logView(-3)), /Recent decisions \(1\)/);
});
test("learning file: two routers sharing a state directory do not erase each other's updates", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  const a = new Autorouter(mockHost(() => "complex").pi, {
    ...box.deps,
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  a.learning = emptyLearning();
  a.saveLearning();
  // B loads the (empty) state now and keeps it in memory, like a second omp process started earlier.
  const b = new Autorouter(mockHost(() => "simple").pi, {
    ...box.deps,
    gateway: new FakeGateway(() => ({ status: 200, body: {} })),
  });
  for (let i = 0; i < 5; i++) a.reward({ id: `a${i}`, tier: "complex", reward: -1, source: "explicit" });
  const afterA = structuredClone(a.learning.tiers.get("complex")!);
  assert.equal(afterA.n, 5);
  b.reward({ id: "b0", tier: "simple", reward: 0.1, source: "turn_ok" }); // one clean turn in the other process
  const disk = parseLearning(JSON.parse(fs.readFileSync(path.join(box.stateDir, "learning.json"), "utf8")));
  assert.deepEqual(disk.tiers.get("complex"), afterA, "A's five ratings survive B's write");
  assert.equal(disk.tiers.get("simple")!.n, 1);
  assert.deepEqual(b.learning.tiers.get("complex"), afterA, "B picked up A's state when it wrote");
  a.reward({ id: "a5", tier: "standard", reward: 1, source: "explicit" });
  assert.equal(a.learning.tiers.get("simple")!.n, 1, "and A picks up B's");
  // reset and rebuild go through the same path
  commands(b).learnCommand(["reset"]);
  a.reward({ id: "a6", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(a.learning.tiers.get("complex")!.n, 1, "a reset in one process is not undone by the other's stale copy");
  assert.equal(fs.existsSync(path.join(box.stateDir, "learning.json.lock")), false, "the lock is released");
});
test("undo puts back only the stats the change moved; renaming a tier to its own name keeps them", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({ learning: { minSamples: 0 } }));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  router.learning.tiers.set("standard", { bias: 0.3, gate: 0.1, n: 4, rewardSum: 1, positive: 3, negative: 1 });
  router.learning.tiers.set("simple", { bias: -0.3, gate: 0, n: 2, rewardSum: 2, positive: 2, negative: 0 });
  router.saveLearning();
  router.config.beginHistory();
  assert.deepEqual(
    router.config.apply({ kind: "renameTier", index: 1, name: "standard" }),
    { status: "unchanged" },
    "same name: nothing to do",
  );
  assert.equal(router.learning.tiers.get("standard")?.n, 4, "and the stats are still there");
  assert.equal(router.config.undoDepth(), 0);
  router.config.apply({ kind: "renameTier", index: 1, name: "medium" });
  router.reward({ id: "d1", tier: "medium", reward: 1, source: "explicit" }); // learned after the rename
  router.reward({ id: "d2", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(router.learning.tiers.get("medium")!.n, 5);
  assert.equal(router.config.undo(), "rename standard → medium");
  assert.equal(
    router.learning.tiers.get("standard")?.n,
    5,
    "the rating given under the new name is kept under the old one",
  );
  assert.equal(router.learning.tiers.get("medium"), undefined);
  assert.equal(router.learning.tiers.get("complex")!.n, 1, "what other tiers learned meanwhile is not rolled back");
  router.config.apply({ kind: "deleteTier", index: 0 });
  assert.equal(router.learning.tiers.get("simple"), undefined);
  router.reward({ id: "d3", tier: "complex", reward: -1, source: "explicit" });
  assert.equal(router.config.undo(), "delete tier simple");
  assert.deepEqual(router.learning.tiers.get("simple"), {
    bias: -0.3,
    gate: 0,
    n: 2,
    rewardSum: 2,
    positive: 2,
    negative: 0,
  });
  assert.equal(router.learning.tiers.get("complex")!.n, 2);
  assert.deepEqual(
    parseLearning(JSON.parse(fs.readFileSync(path.join(box.stateDir, "learning.json"), "utf8"))).tiers,
    router.learning.tiers,
    "disk matches memory",
  );
  router.config.endHistory();
});
test("steer typed while streaming is not routed when its batch is dequeued", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const busy: FakeContext = { ...m.ctx, isIdle: () => false };
  await m.emit("input", { text: "also handle the deadlock case", source: "interactive" }, busy);
  // Dequeued later, possibly joined with another queued message.
  await m.emit("before_agent_start", { reason: "prompt", prompt: "first note\n\nalso handle the deadlock case" }, busy);
  assert.equal(m.host.setModelCalls.length, 0);
  assert.equal(m.gateway.calls.length, 0, "not even classified");
  // A later ordinary prompt still routes.
  await m.emit("before_agent_start", { reason: "prompt", prompt: "investigate the deadlock" });
  assert.equal(m.host.setModelCalls.length, 1);
});
test("session change drops pending outcome: no bogus override penalty", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await router.route("design the sharding scheme", m.ctx, "input");
  // /new or resume onto a session whose model differs.
  m.host.current = { provider: "p", id: "other-session-model" };
  const other = otherSession(m);
  await router.route("design the replication scheme", other, "input");
  const log = fs.readFileSync(path.join(box.stateDir, "decisions.jsonl"), "utf8");
  assert.ok(!log.includes('"source":"override"'), log);
});
test("before_agent_start routes in print mode only: harness prompts in the TUI and RPC are not classified", async () => {
  for (const mode of ["tui", "rpc"]) {
    const m = mockHost(() => "complex");
    registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
    const ctx = { ...m.ctx, mode };
    await m.emit("input", { text: "design the sharding scheme", source: "interactive" }, ctx);
    assert.equal(m.gateway.calls.length, 1, `${mode}: typed prompt classified once`);
    // omp's auto-continue / resume prompt arrives as a different before_agent_start text.
    await m.emit(
      "before_agent_start",
      { reason: "prompt", prompt: "Continue from where you stopped after compaction." },
      ctx,
    );
    assert.equal(m.gateway.calls.length, 1, `${mode}: harness prompt not classified`);
  }
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await m.emit("before_agent_start", { reason: "prompt", prompt: "design the sharding scheme" });
  assert.equal(m.gateway.calls.length, 1, "print mode routes from before_agent_start");
});
test("editor changes build on the file, not on stale memory; undo refuses when the file moved on", () => {
  const tiers = (names: string[]) =>
    names.map((name) => ({ name, model: "auto", thinking: "low", criteria: `${name} work.` }));
  const names = () => (getPath(readUserConfig(box.configFile), "tiers") as Array<{ name: string }>).map((t) => t.name);
  fs.writeFileSync(box.configFile, JSON.stringify({ tiers: tiers(["alpha", "beta", "gamma"]) }));
  const m = mockHost(() => "alpha");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  assert.deepEqual(
    router.cfg.tiers.map((t) => t.name),
    ["alpha", "beta", "gamma"],
  );
  // The user edits the tier list by hand after the router loaded it, without /router reload.
  fs.writeFileSync(box.configFile, JSON.stringify({ tiers: tiers(["alpha", "beta", "gamma", "delta"]) }));
  const refused = router.config.apply({ kind: "tier", index: 1, patch: { thinking: "high" } });
  assert.match(refusal(refused), /changed since the editor loaded it/);
  assert.deepEqual(names(), ["alpha", "beta", "gamma", "delta"], "the hand edit survives");
  assert.deepEqual(
    router.cfg.tiers.map((t) => t.name),
    ["alpha", "beta", "gamma", "delta"],
    "the router reloaded the file",
  );
  // With memory and file in step again, the edit applies on top of the file's own tiers.
  assert.equal(router.config.apply({ kind: "tier", index: 3, patch: { thinking: "high" } }).status, "saved");
  assert.equal((getPath(readUserConfig(box.configFile), "tiers") as Array<{ thinking: string }>)[3]?.thinking, "high");
  // Settings by path are not tier-list edits: they never go stale.
  fs.writeFileSync(box.configFile, JSON.stringify({ tiers: tiers(["alpha", "beta", "gamma"]) }));
  assert.equal(router.config.apply({ kind: "set", path: "routing.minConfidence", value: 0.7 }).status, "saved");
  // Undo must not discard a change made behind its back, and keeps its entry when it refuses.
  router.config.beginHistory();
  router.config.apply({ kind: "set", path: "routing.minConfidence", value: 0.8 });
  const edited = readUserConfig(box.configFile);
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({ ...edited, routing: { ...(edited.routing as object), notify: true } }),
  );
  assert.throws(() => router.config.undo(), /changed since this edit/);
  assert.equal(router.config.undoDepth(), 1, "a refused undo keeps its entry");
  assert.equal(getPath(readUserConfig(box.configFile), "routing.notify"), true);
});
