// The limits of scorecard.json: the escape hatches from the type system and from error handling are
// counted, may not grow, and are tightened when they shrink.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { measureLimited, readLimits, scorecardProblems } from "../scripts/scorecard.ts";
import { defined, useSandbox } from "./helpers.ts";

const box = useSandbox();

test("scorecard: the sources are within the limits of scorecard.json, and no limit has room to spare", () => {
  assert.deepEqual(scorecardProblems(measureLimited(), readLimits()), []);
});

test("scorecard: each escape hatch is counted, and what is not one is not", () => {
  fs.mkdirSync(path.join(box.dir, "src/domain"), { recursive: true });
  fs.writeFileSync(
    path.join(box.dir, "src/domain/example.ts"),
    [
      "export const LEVELS = ['low', 'high'] as const;", // not counted
      "export const a = JSON.parse('1') as number;", // a type assertion
      "export const b = (x: string | undefined) => x!.length;", // a non-null assertion
      "export const c = (x: any) => x;", // any
      "export function d(): number { try { return 1; } catch { return 0; } }", // a silent catch
      "export function e(): number { try { return 1; } catch (err) { return 0; } }", // silent: bound, never read
      "export function f(): string { try { return ''; } catch (err) { return String(err); } }", // not counted
    ].join("\n"),
  );
  fs.writeFileSync(path.join(box.dir, "src/domain/long.ts"), "export const x = 1;\n".repeat(601));
  assert.deepEqual(measureLimited(box.dir), {
    typeAssertions: 1,
    nonNullAssertions: 1,
    explicitAny: 1,
    silentCatches: 2,
    largeSourceFiles: 1,
  });
});

test("scorecard: over a limit says what to use instead; under one says to tighten it; at the limit is quiet", () => {
  const limits = { typeAssertions: 18, nonNullAssertions: 0, explicitAny: 0, silentCatches: 14, largeSourceFiles: 4 };
  assert.deepEqual(scorecardProblems(limits, limits), []);
  const over = defined(scorecardProblems({ ...limits, typeAssertions: 19 }, limits)[0], "an over-limit problem");
  assert.match(over, /^19 type assertions .*; the limit is 18 \(scorecard\.json, "typeAssertions"\)/);
  assert.match(over, /Narrow instead: a type guard .* a parser .*`satisfies`/);
  assert.match(over, /raise the limit by hand in the same PR and say why/);
  const under = defined(scorecardProblems({ ...limits, silentCatches: 12 }, limits)[0], "an under-limit problem");
  assert.match(
    under,
    /^12 `catch` blocks .* under the limit of 14: an improvement\. Run `bun run scorecard --tighten`/,
  );
  assert.equal(scorecardProblems({ ...limits, explicitAny: 1, nonNullAssertions: 2 }, limits).length, 2);
});
