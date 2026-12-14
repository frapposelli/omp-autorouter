// The extension in a real omp (the version pinned in devDependencies), started by scripts/sandbox.ts:
// omp's own extension loader, command registry, model catalog and RPC mode, the gateway child process
// and its protocol. The judge is scripts/fake-judge.ts; nothing leaves the machine.
//
// Run with `bun run e2e`. It is not part of `bun test`: starting omp takes seconds.

import { afterAll, beforeAll, test } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Sandbox } from "../scripts/sandbox.ts";
import { startFakeModel } from "../scripts/fake-model.ts";
import { startSandbox } from "../scripts/sandbox.ts";
import { getPath } from "../src/domain/config.ts";
import { readUserConfig } from "../src/infra/configfile.ts";
import { parseFeatureMap } from "../test/featuremap.ts";
import { readLog } from "../test/helpers.ts";

let omp: Sandbox;
beforeAll(async () => {
  omp = await startSandbox();
}, 90_000);
afterAll(async () => {
  await omp.close();
  fs.rmSync(omp.dir, { recursive: true, force: true });
});

test("omp loads the extension, registers /router, and no /router command reaches the model", async () => {
  const status = await omp.send("/router status");
  assert.equal(status.agentInvoked, false);
  assert.match(status.report, /autorouter\s+● on/);
  // Tiers resolved from omp's own model catalog, in the sandbox's own files.
  assert.match(status.report, /◈ simple\s+\S+\/\S+/);
  assert.match(status.report, new RegExp(`config\\s+${omp.configFile}`));
  const help = await omp.send("/router help");
  assert.match(help.report, /\/router backtest/);
}, 60_000);

test("a classification goes through the gateway child and comes back as a report", async () => {
  const complex = await omp.send("/router test tier:complex design the cache invalidation");
  assert.match(complex.report, /◈ complex\s+█+░*\s+0\.900\s+◀ judge/);
  assert.match(complex.report, /outcome\s+classified\s+→\s+\S+\/\S+/);
  const short = await omp.send("/router test fix typo");
  assert.match(short.report, /◈ simple\s+█+░*\s+0\.900\s+◀ judge/);
  const judges = await omp.send("/router judges");
  assert.match(judges.report, /fake\/judge/);
}, 60_000);

test("a config edit is written to the file, applies to the next classification, and a bad one is refused", async () => {
  const set = await omp.send("/router config set routing.minConfidence 0.95");
  assert.match(set.report, /✓ routing\.minConfidence = 0\.95/);
  assert.equal(getPath(readUserConfig(omp.configFile), "routing.minConfidence"), 0.95);
  const unsure = await omp.send("/router test confidence:0.6 rename the helper in utils please now");
  assert.match(unsure.report, /outcome\s+uncertain:default/);
  const refused = await omp.send("/router config set tiers 5");
  assert.match(refused.report, /✗ not saved: tiers: need at least 2 valid tiers/);
  assert.equal(getPath(readUserConfig(omp.configFile), "tiers"), undefined, "the refused edit left the file alone");
}, 60_000);

test("`/router test` classifies without deciding: nothing is logged, nothing is learned", async () => {
  await omp.send("/router test tier:simple anything");
  assert.deepEqual(readLog(omp.stateDir), { decisions: [], outcomes: [] });
  const learn = await omp.send("/router learn");
  assert.match(learn.report, /n 0/);
}, 60_000);

test("a judge that is down is reported by the command, and omp keeps running", async () => {
  const down = await startSandbox({ judge: "down", config: { routing: { notify: true } } });
  try {
    const failed = await down.send("/router test tier:complex design the cache invalidation");
    assert.match(failed.report, /classifier failed: .*the fake judge is down/);
    const status = await down.send("/router status");
    assert.match(status.report, /autorouter\s+● on/);
  } finally {
    await down.close();
    fs.rmSync(down.dir, { recursive: true, force: true });
  }
}, 90_000);

test("every Try command in docs/features.md is a command omp runs", async () => {
  const map = fs.readFileSync(path.resolve(import.meta.dirname, "../docs/features.md"), "utf8");
  const commands = parseFeatureMap(map).flatMap((f) => f.tryCommands);
  assert.ok(commands.length >= 20, "the map has Try lines");
  const fresh = await startSandbox();
  try {
    for (const command of commands) {
      const reply = await fresh.send(command);
      assert.equal(reply.agentInvoked, false, command);
      assert.ok(reply.report || reply.notices.length, `${command}: answered with a report or a notice`);
      assert.doesNotMatch(reply.report, /unknown subcommand|^! usage:/, command);
    }
  } finally {
    await fresh.close();
    fs.rmSync(fresh.dir, { recursive: true, force: true });
  }
}, 120_000);

test("a routed turn: the prompt is classified, the session moves to the tier's model, that model answers, the turn is learned from", async () => {
  const model = startFakeModel();
  const routed = await startSandbox({ modelServer: model });
  try {
    const hard = await routed.send("tier:complex design the cache invalidation protocol");
    assert.equal(hard.agentInvoked, true, "an ordinary prompt reaches the model");
    assert.deepEqual(model.asked, ["big"], "the session started on small; the router moved it to big before the call");
    const easy = await routed.send("tier:simple fix the typo in the readme");
    assert.deepEqual(model.asked, ["big", "small"], "the next prompt is routed back down");

    const { decisions, outcomes } = readLog(routed.stateDir);
    assert.deepEqual(
      decisions.map((d) => [d.selectedTier, d.action, d.targetModelId, d.reason]),
      [
        ["complex", "switch", "sandbox/big", "classified"],
        ["simple", "switch", "sandbox/small", "classified"],
      ],
    );
    assert.deepEqual(
      outcomes.map((o) => [o.tier, o.source]),
      [
        ["complex", "turn_ok"],
        ["simple", "turn_ok"],
      ],
      "each clean turn is an outcome for the tier that was routed to",
    );
    assert.equal(easy.agentInvoked, true);
    const learn = await routed.send("/router learn");
    assert.match(learn.report, /complex .*n 1/);
  } finally {
    await routed.close();
    model.close();
    fs.rmSync(routed.dir, { recursive: true, force: true });
  }
}, 120_000);

test("`bun run sandbox` takes plain prompts: the fake model answers and the command names the model asked", () => {
  const run = Bun.spawnSync(
    [process.execPath, path.resolve(import.meta.dirname, "../scripts/sandbox.ts"), "/router status", "fix a typo"],
    {
      env: { ...process.env, BUN_BE_BUN: "1" },
    },
  );
  const out = run.stdout.toString();
  assert.equal(run.exitCode, 0, run.stderr.toString());
  assert.match(out, /❯ \/router status\n◈ autorouter/);
  assert.match(out, /❯ fix a typo\nmodel asked: \w+\nDone, answered by \w+\./);
}, 120_000);
