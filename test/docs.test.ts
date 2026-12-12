// The prose an agent or a contributor is told to follow stays true: the commands it gives exist, the
// files it points at exist, the names it gives are in them, and AGENTS.md stays short.

import { test } from "bun:test";
import * as assert from "node:assert/strict";
import { defined } from "./helpers.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "../src/domain/textutil.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const DOCS = ["AGENTS.md", "README.md", "docs/features.md"];
/** Past this, AGENTS.md is turning into the place rules go to be forgotten. */
const AGENTS_MAX_LINES = 60;

function scripts(): string[] {
  const pkg: unknown = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  return isRecord(pkg) && isRecord(pkg.scripts) ? Object.keys(pkg.scripts) : [];
}

/** What `text` says that the repository does not bear out. */
function docProblems(file: string, text: string, known: string[]): string[] {
  const problems: string[] = [];
  for (const m of text.matchAll(/\bbun run ([a-z][\w:-]*)/g))
    if (!known.includes(defined(m[1], "a script name")))
      problems.push(
        `${file}: "bun run ${m[1]}" is not a script in package.json (${known.join(", ")}). Name the command that exists, or add the script.`,
      );
  for (const m of text.matchAll(/`((?:src|test|e2e|scripts|docs|\.github)\/[\w./-]+)`/g))
    if (!fs.existsSync(path.join(REPO, defined(m[1], "a path"))))
      problems.push(`${file}: \`${m[1]}\` does not exist. Name the file that holds this now.`);
  // "`name` (`path`)" and "`name` in `path`": the name is to be found in that file.
  for (const m of text.matchAll(/`(\w+)`(?: \(| in )`((?:src|test|e2e|scripts)\/[\w./-]+)`/g)) {
    const full = path.join(REPO, defined(m[2], "a path"));
    if (fs.existsSync(full) && !new RegExp(`\\b${m[1]}\\b`).test(fs.readFileSync(full, "utf8")))
      problems.push(`${file}: \`${m[1]}\` is not in ${m[2]}. It was renamed or moved: name what replaced it.`);
  }
  return problems;
}

test("docs: every command, path and name that AGENTS.md, the README and the feature map give exists", () => {
  const known = scripts();
  assert.ok(known.includes("check"));
  for (const file of DOCS)
    assert.deepEqual(docProblems(file, fs.readFileSync(path.join(REPO, file), "utf8"), known), []);
});

test("docs: a command, a path or a name that is gone is reported with what to do", () => {
  const stale = [
    "Run `bun run check` and `bun run lint:debt`.",
    "See `src/domain/policy.ts` and `src/domain/gone.ts`.",
    "Use `select` (`src/domain/policy.ts`) or `pickTier` in `src/domain/policy.ts`.",
  ].join("\n");
  const problems = docProblems("AGENTS.md", stale, scripts());
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(defined(problems[0], "a first problem"), /"bun run lint:debt" is not a script in package\.json/);
  assert.match(defined(problems[1], "a second problem"), /`src\/domain\/gone\.ts` does not exist/);
  assert.match(defined(problems[2], "a third problem"), /`pickTier` is not in src\/domain\/policy\.ts/);
});

test("docs: AGENTS.md stays short, and says what to do with a new rule instead of writing it there", () => {
  const text = fs.readFileSync(path.join(REPO, "AGENTS.md"), "utf8");
  const lines = text.trimEnd().split("\n").length;
  assert.ok(
    lines <= AGENTS_MAX_LINES,
    `AGENTS.md has ${lines} lines, over ${AGENTS_MAX_LINES}. It holds what no check can say: before adding to it, turn one of its sentences (or the one you were about to add) into a type, a lint rule or a test, as its section "When you are corrected" describes.`,
  );
  assert.match(text, /^## When you are corrected$/m);
});
