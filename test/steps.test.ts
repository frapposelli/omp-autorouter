// Routing the steps of a long run: a model per subagent (classified on its own assignment), and the
// configured checks run when the main agent is about to stop.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { DEFAULT_CONFIG, validateConfig, warningText } from "../src/domain/config.ts";
import { applyReward, emptyLearning } from "../src/domain/learning.ts";
import { isRecord } from "../src/domain/textutil.ts";
import { RouterCommands } from "../src/host/commands.ts";
import { registerAutorouter } from "../src/host/extension.ts";
import { Autorouter } from "../src/host/router.ts";
import { Subagents } from "../src/host/subagents.ts";
import { Verification } from "../src/host/verification.ts";
import type { MockHost } from "./helpers.ts";
import { cfgWith, defined, key, mockHost, readLog, useSandbox } from "./helpers.ts";

const box = useSandbox();

/** The assignments the judge was asked about, in order. */
function askedAbout(m: MockHost): string[] {
  return m.gateway.calls.flatMap((c) =>
    isRecord(c.body) && isRecord(c.body.state) && typeof c.body.state.current_task === "string"
      ? [c.body.state.current_task]
      : [],
  );
}

test("subagent classify: each task item is judged on its own assignment; mappings and pinned models win", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      routing: { routeSubagents: { enabled: true, classify: true, byAgentName: { explore: "simple" } } },
    }),
  );
  let choice = "simple";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const subagents = new Subagents(router);
  router.syncSession(m.ctx);
  subagents.noteTaskCall({
    toolName: "task",
    toolCallId: "call-1",
    input: {
      context: "Repo: orders service.",
      tasks: [
        { agent: "task", task: "Find why the cache test has a race" },
        { agent: "task", task: "Rename the logger field" },
      ],
    },
  });
  const spawn = (parentToolCallId: string, itemIndex: number) =>
    subagents.model({ agent: "task", modelRole: "task", parentToolCallId, itemIndex }, m.ctx);
  choice = "complex";
  assert.equal((await spawn("call-1", 0))?.model, "cloud/top");
  choice = "simple";
  assert.equal((await spawn("call-1", 1))?.model, "local/qwen");
  assert.deepEqual(
    askedAbout(m),
    ["Repo: orders service.\n\nFind why the cache test has a race", "Repo: orders service.\n\nRename the logger field"],
    "shared context + the item's own task",
  );
  assert.equal(await spawn("call-1", 0), undefined, "an assignment is used once");

  // A flat call is item 0; a caller-pinned model (no role) and an explicit mapping are left alone.
  subagents.noteTaskCall({
    toolName: "task",
    toolCallId: "call-2",
    input: { agent: "task", task: "Investigate the race in the scheduler" },
  });
  assert.equal(
    await subagents.model({ agent: "task", parentToolCallId: "call-2", itemIndex: 0 }, m.ctx),
    undefined,
    "no role: the caller chose the model",
  );
  subagents.noteTaskCall({
    toolName: "task",
    toolCallId: "call-3",
    input: { agent: "explore", task: "Investigate the race in the scheduler" },
  });
  const mapped = await subagents.model(
    { agent: "explore", modelRole: "task", parentToolCallId: "call-3", itemIndex: 0 },
    m.ctx,
  );
  assert.equal(mapped?.model, "local/qwen", "mapping wins");
  assert.equal(askedAbout(m).length, 2, "neither asked the judge");
  subagents.noteTaskCall({ toolName: "read", toolCallId: "call-4", input: { task: "not a task tool" } });
  assert.equal(await spawn("call-4", 0), undefined);

  const { decisions } = readLog(box.stateDir);
  assert.deepEqual(
    decisions.map((d) => [d.trigger, d.selectedTier, d.targetModelId]),
    [
      ["subagent:task", "complex", "cloud/top"],
      ["subagent:task", "simple", "local/qwen"],
    ],
  );
  assert.equal(
    new RouterCommands(router).statusView(m.ctx).last,
    undefined,
    "subagent decisions do not become the session's decision to rate",
  );
  assert.equal(key(m.host.current), "p/start", "the parent session's model is untouched");

  // Off by default: nothing is remembered or classified.
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { routeSubagents: { enabled: true } } }));
  router.reload();
  subagents.noteTaskCall({ toolName: "task", toolCallId: "call-5", input: { task: "Find the race" } });
  assert.equal(await spawn("call-5", 0), undefined);
  assert.equal(askedAbout(m).length, 2);
});

test("subagent classify: a dry run classifies and logs but spawns nothing elsewhere; a judge that is down follows onUnavailable", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({ routing: { dryRun: true, routeSubagents: { enabled: true, classify: true } } }),
  );
  let choice: string | Error = "complex";
  const m = mockHost(() => choice);
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const subagents = new Subagents(router);
  router.syncSession(m.ctx);
  subagents.noteTaskCall({ toolName: "task", toolCallId: "d1", input: { task: "Find the race in the scheduler" } });
  const dry = await subagents.model({ agent: "task", modelRole: "task", parentToolCallId: "d1", itemIndex: 0 }, m.ctx);
  assert.equal(dry, undefined, "a dry run never changes a spawn");
  const [logged] = readLog(box.stateDir).decisions;
  assert.partialDeepStrictEqual(logged, {
    trigger: "subagent:task",
    selectedTier: "complex",
    action: "keep",
    dryRun: true,
  });

  fs.writeFileSync(
    box.configFile,
    JSON.stringify({ routing: { onUnavailable: "default", routeSubagents: { enabled: true, classify: true } } }),
  );
  router.reload();
  choice = new Error("down");
  subagents.noteTaskCall({ toolName: "task", toolCallId: "d2", input: { task: "Find the race in the scheduler" } });
  const down = await subagents.model({ agent: "task", modelRole: "task", parentToolCallId: "d2", itemIndex: 0 }, m.ctx);
  assert.equal(down?.model, "cloud/mid-2", "the default tier's model");
  assert.match(defined(readLog(box.stateDir).decisions[1], "the second decision").reason, /^unavailable:/);
});

test("verify: failing checks continue the run with their output, credit the tier, escalate, and pass", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      learning: { minSamples: 0 },
      verify: { enabled: true, commands: ["bun test"], maxAttempts: 4, escalateAfter: 2 },
    }),
  );
  const m = mockHost(() => "simple");
  const codes = [1, 1, 0];
  m.host.execReply = () => {
    const code = codes.shift() ?? 0;
    const stdout = code ? "FAIL cache.test.ts > expires entries\nexpected 2, got 3" : "all good";
    return { stdout, stderr: "", code, killed: false };
  };
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const verification = new Verification(router);
  const commands = new RouterCommands(router);
  const prompt = async (text: string) => {
    const d = await router.route(text, m.ctx, "input");
    verification.begin(d);
    return d;
  };
  const d = await prompt("fix the cache expiry bug");
  assert.equal(d?.selectedTier, "simple");
  assert.equal(await verification.onSessionStop(m.ctx), undefined, "nothing edited yet: no checks");
  assert.equal(m.host.execCalls.length, 0);

  verification.noteToolResult({ toolName: "edit", isError: false });
  const first = await verification.onSessionStop(m.ctx);
  assert.equal(first?.continue, true);
  assert.match(first?.additionalContext ?? "", /^\[autorouter verify\]/);
  assert.match(first?.additionalContext ?? "", /attempt 1 of 4\): `bun test` exited with code 1/);
  assert.match(first?.additionalContext ?? "", /expected 2, got 3/);
  assert.deepEqual(m.host.execCalls[0], { command: "sh", args: ["-c", "bun test"], cwd: "/work/project" });
  assert.equal(key(m.host.current), "local/qwen", "one failure does not escalate");
  assert.equal(
    await router.route(first?.additionalContext ?? "", m.ctx, "before_agent_start"),
    undefined,
    "the continuation is not a new prompt",
  );

  verification.noteToolResult({ toolName: "write", isError: false });
  const second = await verification.onSessionStop(m.ctx);
  assert.match(second?.additionalContext ?? "", /moved up to tier standard/);
  assert.match(commands.statusView(m.ctx).last?.reason ?? "", /^escalate:verify_fail simple→standard/);
  const escalatedTo = key(m.host.current);
  assert.notEqual(escalatedTo, "local/qwen", "second failure moves one tier up");

  verification.noteToolResult({ toolName: "edit", isError: false });
  assert.equal(await verification.onSessionStop(m.ctx), undefined, "checks pass: the agent may stop");
  assert.ok(m.host.notifications.some((n) => /checks pass \(attempt 3\)/.test(n)));
  assert.equal(await verification.onSessionStop(m.ctx), undefined, "a finished run is not verified again");
  assert.equal(m.host.execCalls.length, 3);

  const { decisions, outcomes } = readLog(box.stateDir);
  assert.deepEqual(
    outcomes.map((o) => [o.tier, o.reward, o.source]),
    [
      ["simple", -0.5, "verify_fail"],
      ["simple", -0.5, "verify_fail"],
      ["standard", 0.5, "verify_pass"],
    ],
  );
  const escalation = decisions.find((r) => r.trigger === "verify");
  assert.equal(escalation?.selectedTier, "standard");
  assert.equal(escalation?.targetModelId, escalatedTo);
  const bias = (tier: string) => router.learning.tiers.get(tier)?.bias ?? 0;
  assert.ok(bias("simple") < 0 && bias("standard") > 0, "failures shifted bias to the tier above; the pass did not");

  // The escalation is not mistaken for a manual override on the next prompt.
  await prompt("now add a test for the expiry path");
  assert.ok(!readLog(box.stateDir).outcomes.some((o) => o.source === "override"), "no override penalty for it");
});

test("verify: stops after maxAttempts, respects dry run, disabled config and onlyAfterEdits", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      verify: {
        enabled: true,
        commands: ["make lint", "make test"],
        maxAttempts: 2,
        escalateAfter: 0,
        onlyAfterEdits: false,
      },
    }),
  );
  const m = mockHost(() => "simple");
  const codes = [0, 1, 1, 0, 0];
  m.host.execReply = () => ({ code: codes.shift() ?? 0, stdout: "", stderr: "", killed: false });
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const verification = new Verification(router);
  const prompt = async (text: string) => verification.begin(await router.route(text, m.ctx, "input"));
  const ran = () => m.host.execCalls.map((c) => c.args[1]);

  await prompt("tidy the parser module");
  const first = await verification.onSessionStop(m.ctx);
  assert.match(first?.additionalContext ?? "", /`make test` exited with code 1/, "the first failure is reported");
  assert.equal(await verification.onSessionStop(m.ctx), undefined, "last attempt failed: the agent may stop");
  assert.ok(m.host.notifications.some((n) => /still failing after 2 attempts/.test(n)));
  assert.deepEqual(ran(), ["make lint", "make test", "make lint"], "the failing first command ends the second pass");
  assert.equal(await verification.onSessionStop(m.ctx), undefined, "no more passes for this prompt");
  assert.equal(key(m.host.current), "local/qwen", "escalateAfter 0 never escalates");

  await prompt("now tidy the lexer module");
  assert.equal(await verification.onSessionStop(m.ctx), undefined);
  assert.equal(ran().length, 5, "a new prompt starts a new run");

  // Dry run: nothing is routed, so nothing is verified.
  await new RouterCommands(router).command("dryrun on", m.ctx);
  await prompt("tidy the printer module");
  assert.equal(await verification.onSessionStop(m.ctx), undefined);
  assert.equal(ran().length, 5);

  // A session that is not the one the run began in is not verified.
  await new RouterCommands(router).command("dryrun off", m.ctx);
  await prompt("tidy the scanner module");
  const elsewhere = { ...m.ctx, sessionManager: { getBranch: () => [], getSessionId: () => "sess-2" } };
  assert.equal(await verification.onSessionStop(elsewhere), undefined);
  assert.equal(ran().length, 5);
});

test("verify: off by default, and a failed or non-editing tool result is not a change", async () => {
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const verification = new Verification(router);
  verification.begin(await router.route("fix the flaky test", m.ctx, "input"));
  verification.noteToolResult({ toolName: "edit", isError: false });
  assert.equal(await verification.onSessionStop(m.ctx), undefined);
  assert.equal(m.host.execCalls.length, 0, "disabled: never runs");

  fs.writeFileSync(box.configFile, JSON.stringify({ verify: { enabled: true, commands: ["true"] } }));
  router.reload();
  verification.begin(await router.route("fix the other flaky test", m.ctx, "input"));
  verification.noteToolResult({ toolName: "edit", isError: true });
  verification.noteToolResult({ toolName: "read", isError: false });
  assert.equal(await verification.onSessionStop(m.ctx), undefined);
  assert.equal(m.host.execCalls.length, 0);
});

test("the extension wires task assignments, tool results and session_stop to the steps", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      routing: { routeSubagents: { enabled: true, classify: true } },
      verify: { enabled: true, commands: ["make test"] },
    }),
  );
  const m = mockHost(() => "complex");
  registerAutorouter(m.pi, { ...box.deps, gateway: m.gateway });
  await m.emit("input", { text: "design the retry policy", source: "interactive" });
  await m.emit("tool_result", { type: "tool_result", toolName: "edit", isError: false });
  m.host.execReply = () => ({ code: 2, stdout: "boom", stderr: "", killed: false });
  const stop = await m.emit("session_stop", { type: "session_stop", signal: new AbortController().signal });
  assert.partialDeepStrictEqual(stop, { continue: true });
  m.emit("tool_call", {
    type: "tool_call",
    toolName: "task",
    toolCallId: "t1",
    input: { task: "Find the race in the scheduler" },
  });
  const model = await m.emit("before_subagent_spawn", {
    type: "before_subagent_spawn",
    agent: "task",
    invocationKind: "task",
    modelRole: "task",
    patterns: [],
    parentToolCallId: "t1",
    itemIndex: 0,
  });
  assert.partialDeepStrictEqual(model, { model: "cloud/top" });
  // Another agent's tool results and stops are none of the router's business.
  const sub = { ...m.ctx, agent: { kind: "sub" } };
  assert.equal(
    await m.emit("session_stop", { type: "session_stop", signal: new AbortController().signal }, sub),
    undefined,
  );
});

test("verify outcomes are directional: a failure moves bias up one tier, a pass only decays the gate", () => {
  const cfg = cfgWith({ learning: { minSamples: 0, lr: 0.2, gateLr: 0.1 } });
  const s = emptyLearning();
  s.tiers.set("standard", { bias: 0, gate: 0.3, n: 0, rewardSum: 0, positive: 0, negative: 0 });
  const stats = (tier: string) => s.tiers.get(tier);
  const reward = (tier: string, value: number, source: "verify_fail" | "verify_pass") =>
    applyReward(s, cfg, { tier, reward: value, source, ts: 1 });
  reward("simple", -0.5, "verify_fail");
  assert.ok(Math.abs((stats("simple")?.bias ?? 0) + 0.1) < 1e-9, "the routed tier goes down");
  assert.ok(Math.abs((stats("standard")?.bias ?? 0) - 0.1) < 1e-9, "the tier above goes up");
  assert.equal(stats("simple")?.gate, 0, "a failing check never raises a gate");
  reward("standard", 0.5, "verify_pass");
  assert.ok(Math.abs((stats("standard")?.bias ?? 0) - 0.1) < 1e-9, "a pass does not move bias");
  assert.ok((stats("standard")?.gate ?? 1) < 0.3, "a pass decays the gate");
  reward("complex", -0.5, "verify_fail");
  assert.equal(stats("complex")?.bias, 0, "no tier above the top: counted only");
});

test("verify config: validated and clamped; enabled without commands warns", () => {
  const { config, warnings } = validateConfig({
    verify: { enabled: true, commands: [], maxAttempts: 99, escalateAfter: -1 },
    learning: { verifyWeight: 3 },
    routing: { routeSubagents: { classify: "yes" } },
  });
  assert.equal(config.verify.maxAttempts, 20);
  assert.equal(config.verify.escalateAfter, 0);
  assert.equal(config.learning.verifyWeight, 1);
  assert.equal(config.routing.routeSubagents.classify, false, "only true turns it on");
  assert.ok(warnings.some((w) => /no verify\.commands/.test(warningText(w))));
  assert.deepEqual(validateConfig(structuredClone(DEFAULT_CONFIG)).warnings, [], "defaults stay clean");
});

test("subagent mappings: names from the file are only names; a mapping is a tier, model or role, never something else", async () => {
  fs.writeFileSync(
    box.configFile,
    JSON.stringify({
      routing: {
        routeSubagents: {
          enabled: true,
          byAgentName: { explore: "simple", broken: 5, blank: "  " },
          byRole: { task: "x/y", constructor: "simple" },
        },
      },
    }),
  );
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const subagents = new Subagents(router);
  assert.deepEqual(
    router.warnings.filter((w) => /byAgentName/.test(w)),
    [
      "routing.routeSubagents.byAgentName.broken: expected a tier, model or role name, dropped",
      "routing.routeSubagents.byAgentName.blank: expected a tier, model or role name, dropped",
    ],
  );
  assert.equal((await subagents.model({ agent: "explore" }, m.ctx))?.model, "local/qwen");
  assert.equal(await subagents.model({ agent: "broken" }, m.ctx), undefined, "a dropped entry maps nothing");
  // Names every object has are not mappings, and a file that does map one gets exactly that.
  for (const agent of ["toString", "__proto__", "hasOwnProperty", "valueOf"])
    assert.equal(await subagents.model({ agent }, m.ctx), undefined, agent);
  assert.equal((await subagents.model({ modelRole: "constructor" }, m.ctx))?.model, "local/qwen");
  assert.equal(await subagents.model({ modelRole: "toString" }, m.ctx), undefined);

  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { routeSubagents: { byRole: ["task"] } } }));
  router.reload();
  assert.ok(router.warnings.some((w) => /byRole: expected an object/.test(w)));
  assert.equal(router.cfg.routing.routeSubagents.byRole.size, 0);
});
