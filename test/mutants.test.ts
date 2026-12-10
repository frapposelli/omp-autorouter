// scripts/mutants.ts itself: it must say so when a fault goes unnoticed, and when a fault no longer
// applies to the code. (That every fault in its list is caught is `bun run mutants`.)

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import type { Fault } from "../scripts/mutants.ts";
import { plantFaults } from "../scripts/mutants.ts";

const run = async (faults: Fault[]) => {
  const said: string[] = [];
  const code = await plantFaults(faults, (line) => said.push(line));
  return { code, said: said.join("\n") };
};

const caught: Fault = {
  name: "an outcome from an unknown source is taken",
  file: "src/domain/records.ts",
  from: " || !isOutcomeSource(r.source))",
  to: ")",
  caughtBy: "test/records.test.ts",
};

test("mutants: a fault the tests catch passes; one they miss fails and says which test file let it through", async () => {
  assert.equal((await run([caught])).code, 0);
  // A fault no test can notice: the text of a comment.
  const missed = await run([
    {
      name: "a comment is reworded",
      file: "src/domain/records.ts",
      from: "export function parseLogRecord",
      to: "/* reworded */ export function parseLogRecord",
      caughtBy: "test/records.test.ts",
    },
  ]);
  assert.equal(missed.code, 1);
  assert.match(missed.said, /0 of 1 faults caught/);
  assert.match(
    missed.said,
    /MISSED {2}a comment is reworded\n\s+test\/records\.test\.ts passes with this fault in src\/domain\/records\.ts/,
  );
  assert.match(missed.said, /Find the test that should .* or add one\./);
}, 60_000);

test("mutants: a fault whose line is gone from the source is reported as stale before anything runs", async () => {
  const stale = await run([{ ...caught, name: "the line was rewritten", from: "this text is nowhere in the file" }]);
  assert.equal(stale.code, 1);
  assert.match(
    stale.said,
    /STALE {2}the line was rewritten\n\s+src\/domain\/records\.ts no longer holds this text exactly once/,
  );
  assert.match(stale.said, /Restate the fault against the new code in scripts\/mutants\.ts/);
});
