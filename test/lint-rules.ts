// Proves each repository lint rule fires on the form it bans and stays quiet on the form it recommends.
// Run with `bun test/lint-rules.ts` (needs the dev dependencies).
//
// The rules under test are the `boundaries` blocks of eslint.config.js: they need no type information,
// so an example is a string of code and the path it pretends to live at.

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
    file: "policy.ts",
    code: 'import { logger } from "@oh-my-pi/pi-coding-agent";\nlogger.warn("x");\n',
    errors: [/exist only inside a running omp.*import type.*dynamic `import\(\)`/s],
  },
  {
    name: "host packages: a multi-line runtime import is refused too",
    file: "index.ts",
    code: 'import {\n  logger,\n} from "@oh-my-pi/pi-coding-agent";\nlogger.warn("x");\n',
    errors: [/exist only inside a running omp/],
  },
  {
    name: "host packages: a deep runtime import and a re-export are refused",
    file: "models.ts",
    code: 'import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";\nexport { signal } from "@oh-my-pi/pi-tui";\nlookup("x");\n',
    errors: [/exist only inside a running omp/, /exist only inside a running omp/],
  },
  {
    name: "host packages: type imports and dynamic imports are fine",
    file: "index.ts",
    code: 'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";\nexport async function f(pi: ExtensionAPI) {\n  const m = await import("@oh-my-pi/pi-coding-agent/config/registry");\n  return [pi, m];\n}\n',
    errors: [],
  },
  {
    name: "host packages: configview.tsx is the module that may import the JSX runtime",
    file: "configview.tsx",
    code: 'import { signal } from "@oh-my-pi/pi-tui";\nexport const rev = signal(0);\n',
    errors: [],
  },
  {
    name: "configview.tsx: a static import is refused; import() and type imports are fine",
    file: "index.ts",
    code: 'import { configNode } from "./configview.tsx";\nimport type { configNode as T } from "./configview.tsx";\nexport const load = () => import("./configview.tsx");\nexport const x: T = configNode;\n',
    errors: [/needs omp's JSX runtime.*dynamic `import\(\)`/s],
  },
  {
    name: "host handlers: a bare handler, inline or by name, is refused and the message shows the wrapped form",
    file: "index.ts",
    code: 'declare const pi: { on(e: string, h: unknown): void };\ndeclare const handler: () => void;\npi.on("agent_end", () => {\n  try {\n    handler();\n  } catch {}\n});\npi.on("input", handler);\n',
    errors: [/guarded\(pi, "event", handler\).*never an empty one/s, /guarded\(pi, "event", handler\)/],
  },
  {
    name: "host handlers: a guarded handler is fine",
    file: "index.ts",
    code: 'declare const pi: { on(e: string, h: unknown): void };\ndeclare function guarded(pi: unknown, e: string, h: () => void): () => void;\npi.on("agent_end", guarded(pi, "agent_end", () => {}));\n',
    errors: [],
  },
  {
    name: "caught errors: asserting Error or ErrnoException is refused; the helpers and instanceof are fine",
    file: "store.ts",
    code: 'declare function errorMessage(e: unknown): string;\ndeclare function errorCode(e: unknown): string | undefined;\ntry {\n  JSON.parse("x");\n} catch (err) {\n  console.log((err as Error).message, (err as NodeJS.ErrnoException).code);\n  console.log(errorMessage(err), errorCode(err), err instanceof Error ? err.stack : "");\n}\n',
    errors: [/errorMessage\(err\).*errorCode\(err\).*instanceof Error/s, /errorMessage\(err\)/],
  },
  {
    name: "config defaults: a literal fallback in clampNum is refused; the DEFAULT_CONFIG value is fine",
    file: "config.ts",
    code: 'declare function clampNum(w: string[], where: string, v: unknown, min: number, max: number, fallback: number): number;\ndeclare const d: { learning: { lr: number } };\ndeclare const raw: { lr: unknown };\nexport const bad = clampNum([], "learning.lr", raw.lr, 0, 1, 0.05);\nexport const good = clampNum([], "learning.lr", raw.lr, 0, 1, d.learning.lr);\n',
    errors: [/defaults have one source: DEFAULT_CONFIG.*d\.<section>\.<setting>/s],
  },
  {
    name: "clamping: both nested Math.min/Math.max orders are refused; clamp and a plain cap are fine",
    file: "configui.ts",
    code: "declare function clamp(v: number, lo: number, hi: number): number;\ndeclare const i: number, n: number;\nexport const a = Math.max(0, Math.min(n - 1, i));\nexport const b = Math.min(n - 1, Math.max(0, i));\nexport const c = clamp(i, 0, n - 1);\nexport const d = Math.min(44, n);\n",
    errors: [/clamp\(value, min, max\).*clampIndex\(index, length\).*`min` wins/s, /clamp\(value, min, max\)/],
  },
  {
    name: "clamping: numbers.ts, where clamp is written, may nest them",
    file: "numbers.ts",
    code: "export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));\n",
    errors: [],
  },
  {
    name: "terminal cells: padEnd/padStart and widths from .length are refused in a view; pad, padLeft and cells are fine",
    file: "reports.ts",
    code: 'declare function pad(t: string, w: number): string;\ndeclare function padLeft(t: string, w: number): string;\ndeclare function cells(t: string): number;\ndeclare const rows: Array<{ name: string }>;\nexport const w1 = Math.max(...rows.map((r) => r.name.length));\nexport const a = rows[0].name.padEnd(w1) + String(3).padStart(4);\nexport const w2 = Math.max(...rows.map((r) => cells(r.name)));\nexport const b = pad(rows[0].name, w2) + padLeft(String(3), 4) + "█".repeat(rows.length);\n',
    errors: [
      /terminal cells.*cells\(text\)/s,
      /String\.padEnd\/padStart misalign rows.*pad\(text, width\).*padLeft/s,
      /padEnd\/padStart/,
    ],
  },
  {
    name: "terminal cells: the same forms outside a view are not this rule's business",
    file: "learning.ts",
    code: 'export const id = String(7).padStart(3, "0");\nexport const longest = Math.max(...["a", "bb"].map((s) => s.length));\n',
    errors: [],
  },
  {
    name: "terminal cells: a view keeps the rules that apply everywhere",
    file: "configui.ts",
    code: "declare const i: number, n: number;\nexport const a = Math.max(0, Math.min(n - 1, i));\n",
    errors: [/clamp\(value, min, max\)/],
  },
];

const eslint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ["**/*.ts", "**/*.tsx"],
      languageOptions: { parser: tseslint.parser },
      plugins: { "@typescript-eslint": tseslint.plugin },
    },
    ...boundaries,
  ],
});

let failed = 0;
for (const c of cases) {
  try {
    const [result] = await eslint.lintText(c.code, { filePath: c.file });
    const messages = result.messages.map((m) => m.message);
    assert.equal(
      messages.length,
      c.errors.length,
      `expected ${c.errors.length} message(s), got:\n${messages.join("\n") || "(none)"}`,
    );
    c.errors.forEach((pattern, i) => assert.match(messages[i], pattern));
    console.log(`ok   ${c.name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${c.name}\n     ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`\n${cases.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
