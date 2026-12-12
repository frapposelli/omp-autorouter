// Proves each repository lint rule fires on the form it bans and stays quiet on the form it recommends.
// Run with `bun test/lint-rules.ts` (needs the dev dependencies).
//
// The rules under test are the `boundaries` blocks of eslint.config.js: they need no type information,
// so an example is a string of code and the path it pretends to live at. The import-cycle rule follows
// real files, so its example is the pair of modules in test/lint-fixtures/cycle.

import * as assert from "node:assert/strict";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { boundaries } from "../eslint.config.js";

interface Case {
  name: string;
  /** Path the example pretends to live at; rules are scoped by path. */
  file: string;
  code: string;
  /** One pattern per expected message, in order. Empty: the example must be clean. */
  errors: RegExp[];
}

const cases: Case[] = [
  {
    name: "host packages: a runtime import is refused, and the message names the alternatives",
    file: "src/host/extension.ts",
    code: 'import { logger } from "@oh-my-pi/pi-coding-agent";\nlogger.warn("x");\n',
    errors: [/exist only inside a running omp.*import type.*dynamic `import\(\)`/s],
  },
  {
    name: "host packages: a multi-line runtime import is refused too",
    file: "src/host/extension.ts",
    code: 'import {\n  logger,\n} from "@oh-my-pi/pi-coding-agent";\nlogger.warn("x");\n',
    errors: [/exist only inside a running omp/],
  },
  {
    name: "host packages: a deep runtime import and a re-export are refused",
    file: "src/host/extension.ts",
    code: 'import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";\nexport { signal } from "@oh-my-pi/pi-tui";\nlookup("x");\n',
    errors: [/exist only inside a running omp/, /exist only inside a running omp/],
  },
  {
    name: "host packages: type imports and dynamic imports are fine",
    file: "src/host/extension.ts",
    code: 'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";\nexport async function f(pi: ExtensionAPI) {\n  const m = await import("@oh-my-pi/pi-coding-agent/config/registry");\n  return [pi, m];\n}\n',
    errors: [],
  },
  {
    name: "host packages: configview.tsx is the module that may import the JSX runtime",
    file: "src/host/configview.tsx",
    code: 'import { signal } from "@oh-my-pi/pi-tui";\nexport const rev = signal(0);\n',
    errors: [],
  },
  {
    name: "configview.tsx: a static import is refused; import() and type imports are fine",
    file: "src/host/extension.ts",
    code: 'import { configNode } from "./configview.tsx";\nimport type { configNode as T } from "./configview.tsx";\nexport const load = () => import("./configview.tsx");\nexport const x: T = configNode;\n',
    errors: [/needs omp's JSX runtime.*dynamic `import\(\)`/s],
  },
  {
    name: "host handlers: a bare handler, inline or by name, is refused and the message shows the wrapped form",
    file: "src/host/extension.ts",
    code: 'declare const pi: { on(e: string, h: unknown): void };\ndeclare const handler: () => void;\npi.on("agent_end", () => {\n  try {\n    handler();\n  } catch {}\n});\npi.on("input", handler);\n',
    errors: [/guarded\(pi, "event", handler\).*never an empty one/s, /guarded\(pi, "event", handler\)/],
  },
  {
    name: "host handlers: a guarded handler is fine",
    file: "src/host/extension.ts",
    code: 'declare const pi: { on(e: string, h: unknown): void };\ndeclare function guarded(pi: unknown, e: string, h: () => void): () => void;\npi.on("agent_end", guarded(pi, "agent_end", () => {}));\n',
    errors: [],
  },
  {
    name: "caught errors: asserting Error or ErrnoException is refused; the helpers and instanceof are fine",
    file: "src/infra/store.ts",
    code: 'declare function errorMessage(e: unknown): string;\ndeclare function errorCode(e: unknown): string | undefined;\ntry {\n  JSON.parse("x");\n} catch (err) {\n  console.log((err as Error).message, (err as NodeJS.ErrnoException).code);\n  console.log(errorMessage(err), errorCode(err), err instanceof Error ? err.stack : "");\n}\n',
    errors: [/errorMessage\(err\).*errorCode\(err\).*instanceof Error/s, /errorMessage\(err\)/],
  },
  {
    name: "config defaults: a literal fallback in clampNum is refused; the DEFAULT_CONFIG value is fine",
    file: "src/domain/config.ts",
    code: [
      "declare function clampNum(w: string[], where: string, v: unknown, range: { min: number; max: number; fallback: number }): number;",
      "declare const d: { learning: { lr: number } };",
      "declare const raw: { lr: unknown };",
      'export const bad = clampNum([], "learning.lr", raw.lr, { min: 0, max: 1, fallback: 0.05 });',
      'export const good = clampNum([], "learning.lr", raw.lr, { min: 0, max: 1, fallback: d.learning.lr });',
      "",
    ].join("\n"),
    errors: [/defaults have one source: DEFAULT_CONFIG.*d\.<section>\.<setting>/s],
  },
  {
    name: "clamping: both nested Math.min/Math.max orders are refused; clamp and a plain cap are fine",
    file: "src/view/configui.ts",
    code: "declare function clamp(v: number, lo: number, hi: number): number;\ndeclare const i: number, n: number;\nexport const a = Math.max(0, Math.min(n - 1, i));\nexport const b = Math.min(n - 1, Math.max(0, i));\nexport const c = clamp(i, 0, n - 1);\nexport const d = Math.min(44, n);\n",
    errors: [/clamp\(value, min, max\).*clampIndex\(index, length\).*`min` wins/s, /clamp\(value, min, max\)/],
  },
  {
    name: "clamping: numbers.ts, where clamp is written, may nest them",
    file: "src/domain/numbers.ts",
    code: "export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));\n",
    errors: [],
  },
  {
    name: "terminal cells: padEnd/padStart and widths from .length are refused in a view; pad, padLeft and cells are fine",
    file: "src/view/reports.ts",
    code: 'declare function pad(t: string, w: number): string;\ndeclare function padLeft(t: string, w: number): string;\ndeclare function cells(t: string): number;\ndeclare const rows: Array<{ name: string }>;\nexport const w1 = Math.max(...rows.map((r) => r.name.length));\nexport const a = rows[0].name.padEnd(w1) + String(3).padStart(4);\nexport const w2 = Math.max(...rows.map((r) => cells(r.name)));\nexport const b = pad(rows[0].name, w2) + padLeft(String(3), 4) + "█".repeat(rows.length);\n',
    errors: [
      /terminal cells.*cells\(text\)/s,
      /String\.padEnd\/padStart misalign rows.*pad\(text, width\).*padLeft/s,
      /padEnd\/padStart/,
    ],
  },
  {
    name: "terminal cells: the same forms outside a view are not this rule's business",
    file: "src/domain/learning.ts",
    code: 'export const id = String(7).padStart(3, "0");\nexport const longest = Math.max(...["a", "bb"].map((s) => s.length));\n',
    errors: [],
  },
  {
    name: "terminal cells: a view keeps the rules that apply everywhere",
    file: "src/view/configui.ts",
    code: "declare const i: number, n: number;\nexport const a = Math.max(0, Math.min(n - 1, i));\n",
    errors: [/clamp\(value, min, max\)/],
  },
  {
    name: "layers: src/domain imports only src/domain and node:crypto, never omp, and never reads process",
    file: "src/domain/policy.ts",
    code: [
      'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
      'import * as fs from "node:fs";',
      'import { Store } from "../infra/anything.ts";',
      'import { seg } from "../view/anything.ts";',
      'import { Autorouter } from "../host/anything.ts";',
      'import { createHash } from "node:crypto";',
      'import { clamp } from "./anything.ts";',
      "export const home = process.env.HOME;",
      "export const all: unknown[] = [fs, Store, seg, Autorouter, createHash, clamp];",
      "export type Api = ExtensionAPI;",
      "",
    ].join("\n"),
    errors: [
      /Only src\/host knows omp, even as a type.*interface of its own/s,
      /This layer does no I\/O.*src\/infra.*node:crypto/s,
      /src\/infra does the I\/O.*GatewayTransport/s,
      /src\/view turns data into terminal rows/,
      /nothing depends on it/,
      /`process`.*ambient state.*Outside src\/infra.*configfile\.ts/s,
    ],
  },
  {
    name: "layers: src/view may import src/domain, not src/infra, src/host or node built-ins",
    file: "src/view/reports.ts",
    code: [
      'import { percent } from "../domain/anything.ts";',
      'import { seg } from "./anything.ts";',
      'import { Store } from "../infra/anything.ts";',
      'import * as path from "node:path";',
      'import { registerAutorouter } from "../host/anything.ts";',
      "export const all: unknown[] = [percent, seg, Store, path, registerAutorouter];",
      "",
    ].join("\n"),
    errors: [/src\/infra does the I\/O/, /This layer does no I\/O/, /nothing depends on it/],
  },
  {
    name: "layers: src/infra may import src/domain and node built-ins, not src/view, src/host or omp",
    file: "src/infra/store.ts",
    code: [
      'import * as fs from "node:fs";',
      'import { errorCode } from "../domain/anything.ts";',
      'import { seg } from "../view/anything.ts";',
      'import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";',
      "export const pid = process.pid;",
      "export const all: unknown[] = [fs, errorCode, seg];",
      "export type Ctx = ExtensionContext;",
      "",
    ].join("\n"),
    errors: [/src\/view turns data into terminal rows/, /Only src\/host knows omp/],
  },
  {
    name: "layers: src/host may import every layer, and omp as types",
    file: "src/host/extension.ts",
    code: [
      'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
      'import { select } from "../domain/anything.ts";',
      'import { Store } from "../infra/anything.ts";',
      'import { seg } from "../view/anything.ts";',
      "export const all: unknown[] = [select, Store, seg];",
      "export type Api = ExtensionAPI;",
      "",
    ].join("\n"),
    errors: [],
  },
  {
    name: "ambient time and randomness: the real clock and Math.random are refused in src/domain; passed-in ones are fine",
    file: "src/domain/policy.ts",
    code: [
      "export function bad(): unknown[] {",
      "  return [Date.now(), new Date(), Math.random()];",
      "}",
      "export function good(now: () => number, rng: () => number, ts: number): unknown[] {",
      "  return [now(), new Date(now()), new Date(ts), rng(), Math.round(1.5)];",
      "}",
      "",
    ].join("\n"),
    errors: [
      /clock is passed in.*`now: \(\) => number`.*src\/infra\/system\.ts/s,
      /clock is passed in/,
      /Randomness is passed in.*`rng: \(\) => number`/s,
    ],
  },
  {
    name: "ambient state: src/host and src/view may not read the clock or process either",
    file: "src/host/extension.ts",
    code: "export const started = Date.now();\nexport const home = process.env.HOME;\n",
    errors: [/clock is passed in.*`this\.now\(\)`/s, /`process`.*ambient state/s],
  },
  {
    name: "ambient state: src/infra is where the real clock, randomness and environment are read",
    file: "src/infra/system.ts",
    code: "export const system = { now: () => Date.now(), random: () => Math.random(), home: process.env.HOME };\n",
    errors: [],
  },
  {
    name: "log codes: a reason or a source is not taken apart as text; parseReason and === are fine",
    file: "src/view/reports.ts",
    code: [
      'import { parseReason } from "../domain/anything.ts";',
      "export function bad(d: { reason: string }, source: string): unknown[] {",
      '  return [d.reason.startsWith("uncertain"), d.reason.slice(12), source.startsWith("judge_")];',
      "}",
      "export function good(d: { reason: string }, source: string, re: RegExp): unknown[] {",
      '  return [parseReason(d.reason), d.reason === "classified", source === "explicit", re.source];',
      "}",
      "",
    ].join("\n"),
    errors: [/codes, not text.*parseReason\(reason\).*src\/domain\/codes\.ts/s, /codes, not text/, /codes, not text/],
  },
  {
    name: "log codes: src/domain/codes.ts is where the text form is read",
    file: "src/domain/codes.ts",
    code: 'export const cut = (reason: string): string => reason.slice(0, reason.indexOf(":"));\n',
    errors: [],
  },
  {
    name: "unchecked data: JSON.parse is not given a type with `as`; unknown and a parser are fine",
    file: "src/infra/store.ts",
    code: [
      "interface Rec { id: string }",
      "export const bad = (text: string): Rec => JSON.parse(text) as Rec;",
      "export const raw = (text: string): unknown => JSON.parse(text) as unknown;",
      "export function good(text: string, parse: (x: unknown) => Rec | undefined): Rec | undefined {",
      "  const doc: unknown = JSON.parse(text);",
      "  return parse(doc);",
      "}",
      "",
    ].join("\n"),
    errors: [/JSON\.parse returns data nobody has checked.*parseLogRecord.*src\/domain\/records\.ts/s],
  },
  {
    name: "parameters: more than four positional ones are refused; four and an options object are fine",
    file: "src/domain/models.ts",
    code: [
      "export function bad(tier: string, index: number, pool: string[], needs?: number, blocked?: string[]): number {",
      "  return tier.length + index + pool.length + (needs ?? 0) + (blocked?.length ?? 0);",
      "}",
      "export const alsoBad = (a: number, b: number, c: number, d: number, e: number): number => a + b + c + d + e;",
      "export function good(tier: string, index: number, pool: string[], opts: { needs?: number } = {}): number {",
      "  return tier.length + index + pool.length + (opts.needs ?? 0);",
      "}",
      "",
    ].join("\n"),
    errors: [
      /More than four positional parameters.*resolveTier.*src\/domain\/models\.ts/s,
      /More than four positional/,
    ],
  },
  {
    name: "tests: waiting on a timer is refused in either form; one turn of the event loop is fine",
    file: "test/router.test.ts",
    code: [
      "export function sleep(ms: number): Promise<void> {",
      "  const { promise, resolve } = Promise.withResolvers<void>();",
      "  setTimeout(resolve, ms);",
      "  return promise;",
      "}",
      "export const nap = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));",
      "export function flush(): Promise<void> {",
      "  const { promise, resolve } = Promise.withResolvers<void>();",
      "  setImmediate(resolve);",
      "  return promise;",
      "}",
      "",
    ].join("\n"),
    errors: [/A test that waits on a timer.*`await flush\(\)`.*\{ now \}/s, /A test that waits on a timer/],
  },
  {
    name: "assertions: `as unknown as T` is refused in the sources; a value that fits a described type needs none",
    file: "src/host/extension.ts",
    code: [
      "interface Host { setModel(id: string): Promise<boolean> }",
      "declare const fake: { setModel(id: string): Promise<boolean>; calls: string[] };",
      "export const bad = fake as unknown as Host;",
      "export const good: Host = fake;",
      "",
    ].join("\n"),
    errors: [/`as unknown as T` tells the compiler to stop checking.*RouterHost, RouterContext.*src\/host\/port\.ts/s],
  },
  {
    name: "assertions: a test may hand the code a deliberately malformed value",
    file: "test/config.test.ts",
    code: "interface Config { enabled: boolean }\nexport const hostile = { enabled: 5 } as unknown as Config;\n",
    errors: [],
  },
  {
    name: "switching a check off: an eslint-disable comment is refused, and the rule it names still fires",
    file: "src/domain/example.ts",
    code: "// eslint-disable-next-line no-restricted-syntax\nexport const startedAt = Date.now();\n",
    errors: [
      /has no effect because you have 'noInlineConfig'/,
      /`eslint-disable` switches a check off.*Fix what the check reports.*AGENTS\.md/s,
      /The clock is passed in/,
    ],
  },
  {
    name: "switching a check off: @ts-ignore, @ts-expect-error, @ts-nocheck and prettier-ignore are refused in sources and tests",
    file: "test/example.test.ts",
    code: "// @ts-nocheck\n// @ts-ignore\nexport const a = 1;\n/* @ts-expect-error */\nexport const b = 2;\n// prettier-ignore\nexport const c = 3;\n",
    errors: [
      /`@ts-nocheck` switches/,
      /`@ts-ignore` switches/,
      /`@ts-expect-error` switches/,
      /`prettier-ignore` switches/,
    ],
  },
  {
    name: "switching a check off: a type test may expect errors (that is what it is), and ordinary comments are fine",
    file: "test/types/example.ts",
    code: '// Each line below must not compile.\n// @ts-expect-error a number is not a string.\nexport const s: string = 1;\n/** Disables nothing. */\nexport const t = "x";\n',
    errors: [],
  },
];

const eslint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ["**/*.ts", "**/*.tsx"],
      languageOptions: { parser: tseslint.parser, globals: { process: "readonly" } },
      plugins: { "@typescript-eslint": tseslint.plugin },
    },
    ...boundaries,
  ],
});

let failed = 0;
const check = async (name: string, lint: () => Promise<ESLint.LintResult[]>, errors: RegExp[]): Promise<void> => {
  try {
    const messages = (await lint()).flatMap((result) => result.messages.map((m) => m.message));
    assert.equal(
      messages.length,
      errors.length,
      `expected ${errors.length} message(s), got:\n${messages.join("\n") || "(none)"}`,
    );
    errors.forEach((pattern, i) => assert.match(messages[i] ?? "", pattern));
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}\n     ${err instanceof Error ? err.message : String(err)}`);
  }
};

for (const c of cases) await check(c.name, () => eslint.lintText(c.code, { filePath: c.file }), c.errors);
await check(
  "import cycles: two modules that import each other at runtime are refused",
  () => eslint.lintFiles(["test/lint-fixtures/cycle/a.ts", "test/lint-fixtures/cycle/b.ts"]),
  [/Dependency cycle detected/, /Dependency cycle detected/],
);
await check(
  "import cycles: a one-way import is fine",
  () => eslint.lintFiles(["test/lint-fixtures/cycle/leaf.ts", "test/lint-fixtures/cycle/uses-leaf.ts"]),
  [],
);

const total = cases.length + 2;
console.log(`\n${total - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
