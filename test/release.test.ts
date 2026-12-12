import { test } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { defined } from "./helpers.ts";

const read = (file: string): string => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const manifest: unknown = JSON.parse(read("package.json"));
/** A string found at `path` in package.json. */
function fromManifest(...path: string[]): string {
  let at: unknown = manifest;
  for (const key of path) at = typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  assert.equal(typeof at, "string", `package.json has no ${path.join(".")}`);
  return String(at);
}
const workflow = read(".github/workflows/test.yml");

test("release: the changelog's latest release is the package version, under an Unreleased section", () => {
  const headings = [...read("CHANGELOG.md").matchAll(/^## \[([^\]]+)\](?: - (\S+))?$/gm)].map((m) => ({
    version: defined(m[1], "a version"),
    date: m[2],
  }));
  assert.equal(headings[0]?.version, "Unreleased", "CHANGELOG.md starts with `## [Unreleased]`: new entries go there");
  assert.equal(
    headings[1]?.version,
    fromManifest("version"),
    "The newest release in CHANGELOG.md and `version` in package.json differ. A release changes both: rename `## [Unreleased]` to `## [x.y.z] - YYYY-MM-DD`, add a new empty `## [Unreleased]` above it, and set the same x.y.z in package.json.",
  );
  for (const h of headings.slice(1)) {
    assert.match(h.version, /^\d+\.\d+\.\d+$/, `release heading "${h.version}" is not x.y.z`);
    assert.match(h.date ?? "", /^\d{4}-\d{2}-\d{2}$/, `release ${h.version} has no ISO date`);
  }
});

test("CI: actions are pinned to commits, Bun is the version the types are for, and every check runs", () => {
  const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)];
  assert.ok(uses.length > 0);
  for (const use of uses) {
    const action = defined(use[1], "an action");
    const rest = defined(use[2], "the rest of the line");
    assert.match(
      action,
      /@[0-9a-f]{40}$/,
      `${action}: pin the action to a full commit hash (a tag can be moved to other code) and keep the tag in a comment`,
    );
    assert.match(rest, /#\s*v\d/, `${action}: say which release the commit is in a trailing comment (# v4)`);
  }
  assert.equal(
    /bun-version:\s*"([^"]+)"/.exec(workflow)?.[1],
    fromManifest("devDependencies", "@types/bun"),
    "CI's Bun and @types/bun in package.json are different versions: the type check would describe a Bun the tests do not run on",
  );
  assert.match(workflow, /^permissions:\n\s+contents: read$/m, "the workflow's token is read-only");
  // `bun run check` is what a contributor runs; CI runs the same steps one by one so a failure names its step.
  const steps = fromManifest("scripts", "check").split(" && ");
  const ran = [...workflow.matchAll(/^\s*run:\s*(.+)$/gm)].map((m) => defined(m[1], "a command").trim());
  for (const step of steps)
    assert.ok(
      ran.includes(step),
      `"${step}" is part of \`bun run check\` (package.json) but no step of .github/workflows/test.yml runs it`,
    );
  // Twice now a test that takes 2 s here took over 5 s on a runner and failed there by timing out.
  const limit = Number(/^bun test --timeout (\d+)$/.exec(fromManifest("scripts", "test"))?.[1]);
  assert.ok(
    limit >= 20_000 && steps.includes("bun run test"),
    'A CI runner is two to three times slower than a workstation, and `bun test` gives a test 5 s. The "test" script in package.json must be `bun test --timeout <ms>` with at least 20000, and `bun run check` must run the tests through it (`bun run test`), so a test that is merely slow there is not reported as broken.',
  );
});
