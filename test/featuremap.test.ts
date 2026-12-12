// docs/features.md stays true: what it names exists, and what exists is named in it.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { plainRows } from "../src/view/report.ts";
import { helpRows } from "../src/view/reports.ts";
import { featureMapProblems, parseFeatureMap } from "./featuremap.ts";
import { useSandbox } from "./helpers.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const MAP = fs.readFileSync(path.join(REPO, "docs/features.md"), "utf8");
const box = useSandbox();

/** The words after `/router` in the help: `on|off` is two of them. */
function helpSubcommands(): string[] {
  const words = [...plainRows(helpRows()).matchAll(/^\s*\/router ([a-z|]+)/gm)].flatMap((m) => m[1]?.split("|") ?? []);
  return [...new Set(words)];
}

test("feature map: every path, name and test it gives exists, and every source file, test file and subcommand is in it", () => {
  const subcommands = helpSubcommands();
  assert.ok(subcommands.includes("backtest") && subcommands.includes("off"), "the help lists the subcommands");
  assert.deepEqual(featureMapProblems(MAP, REPO, subcommands), []);
  assert.ok(parseFeatureMap(MAP).length >= 10);
});

test("feature map: each way it can go stale is reported, with what to do about it", () => {
  // A repository of three files, and a map that is wrong about it in every way the check knows.
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(box.dir, file)), { recursive: true });
    fs.writeFileSync(path.join(box.dir, file), text);
  };
  write("src/domain/policy.ts", "export function select() {}\n");
  write("src/domain/unmapped.ts", "export const x = 1;\n");
  write("test/policy.test.ts", 'test("gate below confidence keeps the model", () => {});\n');
  write("test/unmapped.test.ts", 'test("something", () => {});\n');
  fs.mkdirSync(path.join(box.dir, "e2e"));
  const good = [
    "## Routing",
    "",
    "- Code: `src/domain/policy.ts` (`select`)",
    '- Tests: `test/policy.test.ts` "gate below confidence"',
    "- Try: `/router test x`",
    "",
  ].join("\n");
  assert.deepEqual(
    featureMapProblems(good, box.dir, ["test"]).map((p) => p.split(".")[0]),
    ["src/domain/unmapped", "test/unmapped"],
    "only the two files no entry names",
  );

  const stale = [
    "## Routing",
    "",
    "- Code: `src/domain/policy.ts` (`select`, `choose`), `src/domain/gone.ts`",
    '- Tests: `test/policy.test.ts` "gate above confidence"; `test/gone.test.ts` "x"',
    "- Try: `/router test x`, `bun test`",
    "",
    "## Half an entry",
    "",
    "- Code: `src/domain/unmapped.ts`",
    "",
  ].join("\n");
  const problems = featureMapProblems(stale, box.dir, ["test", "backtest"]);
  for (const expected of [
    /"Routing": `choose` is not in src\/domain\/policy\.ts\. It was renamed or moved/,
    /"Routing": src\/domain\/gone\.ts does not exist/,
    /"Routing": no test in test\/policy\.test\.ts has "gate above confidence" in its name/,
    /"Routing": test\/gone\.test\.ts does not exist/,
    /"Routing": `bun test` is not a \/router command/,
    /"Half an entry": an entry needs a "- Code:", a "- Tests:" and a "- Try:" line/,
    /^test\/unmapped\.test\.ts is in no entry/,
    /^"\/router backtest" is in \/router help and in no "- Try:" line/,
  ])
    assert.ok(
      problems.some((p) => expected.test(p)),
      `${expected} in:\n${problems.join("\n")}`,
    );
  assert.equal(problems.length, 8, problems.join("\n"));
});
