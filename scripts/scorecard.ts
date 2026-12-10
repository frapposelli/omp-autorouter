// The numbers this repository is held to, counted from the code as it is.
//
//   bun run scorecard             print them (Markdown; CI puts this in the job summary)
//   bun run scorecard --tighten   after an improvement: lower the limits in scorecard.json to what is measured
//
// The first group are limits (scorecard.json): escape hatches from the type system and from error
// handling. test/scorecard.test.ts fails when one is exceeded, and when one could be lowered and was
// not. Raising a limit is a hand edit of scorecard.json, to be justified in the PR that does it; there
// is no command for it on purpose.
// The second group is information: how much is checked, and how.

import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { isRecord } from "../src/domain/textutil.ts";

const REPO = path.resolve(import.meta.dirname, "..");
export const LIMITS_FILE = "scorecard.json";
/** Past this many lines a source file is "large": the count of those may not grow. */
const LARGE_FILE_LINES = 600;

/** What is limited: lower is better for each. What it is, why it is counted, and what to do instead. */
export const LIMITED = {
  typeAssertions: {
    what: "type assertions (`x as T`, not `as const`) in src/",
    instead:
      "An `as` tells the compiler to stop checking and the reader to take your word. Narrow instead: a type guard (`isRecord`, `isOutcomeSource`), a parser for data from outside (`parseLogRecord` in src/domain/records.ts), `satisfies`, or `typeof` / `in`.",
  },
  nonNullAssertions: {
    what: "non-null assertions (`x!`) in src/",
    instead:
      "`!` says a value is there without checking. Check it (`if (!x) return …`), give a default (`??`), or change the type so it cannot be missing.",
  },
  explicitAny: {
    what: "`any` written out in src/",
    instead: "`any` switches type checking off for everything it touches. Use `unknown` and narrow it.",
  },
  silentCatches: {
    what: "`catch` blocks in src/ that never look at the error",
    instead:
      'A catch that ignores what it caught hides every failure, not only the expected one. Catch the case you mean (`errorCode(err) === "ENOENT"`, as in src/infra/store.ts) and let the rest surface, or report it with `errorMessage(err)`.',
  },
  largeSourceFiles: {
    what: `source files over ${LARGE_FILE_LINES} lines`,
    instead:
      "A new large file is a second responsibility that moved in. Put it in a module of its own; docs/features.md shows what lives where.",
  },
} as const;

type Limited = keyof typeof LIMITED;
export type Limits = Record<Limited, number>;
const KEYS = Object.keys(LIMITED) as Limited[];

function filesUnder(repo: string, dir: string, suffix: RegExp): string[] {
  const root = path.join(repo, dir);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => suffix.test(f))
    .map((f) => path.join(dir, f))
    .sort();
}

const read = (file: string): string => fs.readFileSync(path.join(REPO, file), "utf8");
const lines = (text: string): number => text.trimEnd().split("\n").length;
const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;

/** Whether the error a catch clause binds is ever read inside it. */
function looksAtError(clause: ts.CatchClause): boolean {
  const name = clause.variableDeclaration?.name;
  if (!name || !ts.isIdentifier(name)) return false;
  let used = false;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name.text) used = true;
    else ts.forEachChild(node, visit);
  };
  visit(clause.block);
  return used;
}

/** What is limited, counted in the sources under `repo`/src. */
export function measureLimited(repo: string = REPO): Limits {
  const limited: Limits = {
    typeAssertions: 0,
    nonNullAssertions: 0,
    explicitAny: 0,
    silentCatches: 0,
    largeSourceFiles: 0,
  };
  for (const file of filesUnder(repo, "src", /\.tsx?$/)) {
    const text = fs.readFileSync(path.join(repo, file), "utf8");
    if (lines(text) > LARGE_FILE_LINES) limited.largeSourceFiles++;
    const visit = (node: ts.Node): void => {
      if (ts.isAsExpression(node) && !ts.isConstTypeReference(node.type)) limited.typeAssertions++;
      else if (ts.isNonNullExpression(node)) limited.nonNullAssertions++;
      else if (node.kind === ts.SyntaxKind.AnyKeyword) limited.explicitAny++;
      else if (ts.isCatchClause(node) && !looksAtError(node)) limited.silentCatches++;
      ts.forEachChild(node, visit);
    };
    visit(
      ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      ),
    );
  }
  return limited;
}

/** Not limited: how much there is, and how much of it is checked how. */
function info(): Record<string, number | string> {
  const sources = filesUnder(REPO, "src", /\.tsx?$/).map((file) => ({ file, lines: lines(read(file)) }));
  const largest = sources.reduce((a, b) => (b.lines > a.lines ? b : a));
  const tests = filesUnder(REPO, "test", /\.test\.ts$/).map(read);
  return {
    "source lines (src/)": sources.reduce((n, s) => n + s.lines, 0),
    "largest source file": `${largest.file} (${largest.lines})`,
    "tests (bun test)": tests.reduce((n, t) => n + count(t, /^\s*test\(/gm), 0),
    "of which properties on generated input": count(read("test/properties.test.ts"), /^test\(/gm),
    "end-to-end tests in a real omp": count(read("e2e/host.e2e.ts"), /^test\(/gm),
    // Two more than the listed cases: the import-cycle rule is proven on files, not on a string.
    "lint rules proven on examples (cases)": count(read("test/lint-rules.ts"), /^\s+name: "/gm) + 2,
    "planted faults the tests must catch": count(read("scripts/mutants.ts"), /^\s+caughtBy: (?!string)/gm),
    "features mapped to code, tests and a command": count(read("docs/features.md"), /^## /gm),
    "AGENTS.md lines": lines(read("AGENTS.md")),
  };
}

export function readLimits(): Limits {
  const raw: unknown = JSON.parse(read(LIMITS_FILE));
  const limit = (key: Limited): number => {
    const value = isRecord(raw) ? raw[key] : undefined;
    if (typeof value !== "number") throw new Error(`${LIMITS_FILE}: "${key}" must be a number`);
    return value;
  };
  return {
    typeAssertions: limit("typeAssertions"),
    nonNullAssertions: limit("nonNullAssertions"),
    explicitAny: limit("explicitAny"),
    silentCatches: limit("silentCatches"),
    largeSourceFiles: limit("largeSourceFiles"),
  };
}

/** What is wrong between what was measured and the limits, one message each; empty when they agree. */
export function scorecardProblems(measured: Limits, limits: Limits): string[] {
  const problems: string[] = [];
  for (const key of KEYS) {
    const { what, instead } = LIMITED[key];
    if (measured[key] > limits[key])
      problems.push(
        `${measured[key]} ${what}; the limit is ${limits[key]} (${LIMITS_FILE}, "${key}"). ${instead} If this one is right and cannot be avoided, raise the limit by hand in the same PR and say why in its description.`,
      );
    else if (measured[key] < limits[key])
      problems.push(
        `${measured[key]} ${what}, under the limit of ${limits[key]}: an improvement. Run \`bun run scorecard --tighten\` so the limit follows it down and the room is not used up later.`,
      );
  }
  return problems;
}

function render(measured: Limits, limits: Limits): string {
  const rows = [
    "### Scorecard",
    "",
    "| Limited (lower is better) | Now | Limit |",
    "|---|---:|---:|",
    ...KEYS.map((k) => `| ${LIMITED[k].what} | ${measured[k]} | ${limits[k]} |`),
    "",
    "| Checked | |",
    "|---|---:|",
    ...Object.entries(info()).map(([k, v]) => `| ${k} | ${v} |`),
  ];
  return rows.join("\n");
}

if (import.meta.main) {
  const measured = measureLimited();
  if (process.argv.includes("--tighten")) {
    const limits = readLimits();
    const next = { ...limits };
    for (const key of KEYS) next[key] = Math.min(limits[key], measured[key]);
    fs.writeFileSync(path.join(REPO, LIMITS_FILE), `${JSON.stringify(next, null, 2)}\n`);
  }
  console.log(render(measured, readLimits()));
}
