// Do the tests notice when the code is wrong? Each entry below is one fault, planted in a copy of the
// sources; the test file named with it must then fail. A fault that goes unnoticed is a gap in the
// tests, and is reported as one.
//
//   bun run mutants              every fault
//   bun run mutants breaker      the faults whose name or file has "breaker" in it
//
// Nothing in the working tree is touched: the faults are planted in copies under the temp directory.
//
// A fault is a line of source and what to put in its place. When the line changes, the script says so
// and stops: restate the fault against the new code (or drop it, if the code it broke is gone).
// When you fix a bug the tests had missed, add the bug here as a fault, next to the test that now
// catches it.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clamp } from "../src/domain/numbers.ts";

export interface Fault {
  /** What goes wrong, in a few words. */
  name: string;
  file: string;
  /** Text that occurs exactly once in `file`. */
  from: string;
  to: string;
  /** The test file that must fail with the fault in place. */
  caughtBy: string;
}

const LEARNING = "src/domain/learning.ts";
const POLICY = "src/domain/policy.ts";
const BREAKER = "src/domain/breaker.ts";
const TURN = "src/domain/turn.ts";
const REPORT = "src/view/report.ts";
const TEXT = "src/domain/textutil.ts";
const CONFIG = "src/domain/config.ts";
const PROPERTIES = "test/properties.test.ts";

const FAULTS: Fault[] = [
  // ── learning ──
  {
    name: "learning: a gate is not capped at maxGate",
    file: LEARNING,
    from: "t.gate = clamp(r < 0 ? t.gate + L.gateLr * -r : t.gate - (L.gateLr * r) / 2, 0, L.maxGate);",
    to: "t.gate = Math.max(0, r < 0 ? t.gate + L.gateLr * -r : t.gate - (L.gateLr * r) / 2);",
    caughtBy: PROPERTIES,
  },
  {
    name: "learning: bias is not capped after re-centering",
    file: LEARNING,
    from: "for (const n of names) stats(s, n).bias = clamp(stats(s, n).bias - mean, -L.maxBias, L.maxBias);",
    to: "for (const n of names) stats(s, n).bias = stats(s, n).bias - mean;",
    caughtBy: PROPERTIES,
  },
  {
    name: "learning: a judge verdict's bias step is not capped",
    file: LEARNING,
    from: "  n.bias = clamp(n.bias + step, -L.maxBias, L.maxBias);",
    to: "  n.bias = n.bias + step;",
    caughtBy: PROPERTIES,
  },
  {
    name: "learning: a reward that is not a number is taken",
    file: LEARNING,
    from: "if (!names.includes(tier) || !Number.isFinite(reward)) return;",
    to: "if (!names.includes(tier)) return;",
    caughtBy: PROPERTIES,
  },
  {
    name: "learning: bias moves before minSamples",
    file: LEARNING,
    from: "if (t.n < cfg.learning.minSamples) return;",
    to: "if (t.n <= 0) return;",
    caughtBy: "test/learning.test.ts",
  },
  // ── policy ──
  {
    name: "policy: the gate is missed by 0.2",
    file: POLICY,
    from: "if (conf < gate) {",
    to: "if (conf < gate - 0.2) {",
    caughtBy: PROPERTIES,
  },
  {
    name: "policy: escalation from the highest tier wraps to the lowest",
    file: POLICY,
    from: "const up = tiers[tiers.indexOf(best) + 1] ?? best;",
    to: "const up = tiers[tiers.indexOf(best) + 1] ?? tiers[0];",
    caughtBy: PROPERTIES,
  },
  {
    name: "policy: the judge's remainder is spread over the wrong number of tiers",
    file: POLICY,
    from: "const rest = tiers.length > 1 ? (1 - c.confidence) / (tiers.length - 1) : 0;",
    to: "const rest = (1 - c.confidence) / tiers.length;",
    caughtBy: PROPERTIES,
  },
  // ── circuit breaker ──
  {
    name: "breaker: a failure while open keeps the old cooldown",
    file: BREAKER,
    from: "if (e.failures >= c.failureThreshold) e.openedAt = this.now();",
    to: 'if (e.failures >= c.failureThreshold && before !== "open") e.openedAt = this.now();',
    caughtBy: "test/breaker.test.ts",
  },
  {
    name: "breaker: the cooldown ends one millisecond late",
    file: BREAKER,
    from: 'return this.now() - e.openedAt < c.cooldownMs ? "open" : "half-open";',
    to: 'return this.now() - e.openedAt <= c.cooldownMs ? "open" : "half-open";',
    caughtBy: "test/breaker.test.ts",
  },
  {
    name: "breaker: a half-open model is still blocked",
    file: BREAKER,
    from: 'if (this.stateOf(e) === "open") out.add(key);',
    to: 'if (this.stateOf(e) !== "closed") out.add(key);',
    caughtBy: "test/breaker.test.ts",
  },
  {
    name: "breaker: the user is told again while the circuit is already open",
    file: BREAKER,
    from: 'return before !== "open" && this.stateOf(e) === "open";',
    to: 'return this.stateOf(e) === "open";',
    caughtBy: "test/breaker.test.ts",
  },
  {
    name: "breaker: success keeps the model on record",
    file: BREAKER,
    from: "    this.entries.delete(key);\n  }\n\n  /** Close one circuit",
    to: "    const e = this.entries.get(key);\n    if (e) e.failures = 0;\n  }\n\n  /** Close one circuit",
    caughtBy: "test/breaker.test.ts",
  },
  {
    name: "breaker: every model shares one counter",
    file: BREAKER,
    from: "const e = this.entries.get(key) ?? { failures: 0 };",
    to: 'const e = this.entries.get("a") ?? { failures: 0 };',
    caughtBy: "test/breaker.test.ts",
  },
  // ── the pending turn ──
  {
    name: "turn: a manual switch after a fallback is charged as an override",
    file: TURN,
    from: "if (turn.penalized || turn.fallbackApplied) return same;",
    to: "if (turn.penalized) return same;",
    caughtBy: "test/turn.test.ts",
  },
  {
    name: "turn: a clean-turn reward follows a penalty",
    file: TURN,
    from: "if (!turn.penalized && w.autoPositiveWeight > 0)",
    to: "if (w.autoPositiveWeight > 0)",
    caughtBy: "test/turn.test.ts",
  },
  {
    name: "turn: a second retry charges the circuit again",
    file: TURN,
    from: "if (turn.settled || turn.failed) return same;",
    to: "if (turn.settled) return same;",
    caughtBy: "test/turn.test.ts",
  },
  {
    name: "turn: a model named without its provider is not recognised",
    file: TURN,
    from: 'return f === k || f === k.slice(k.indexOf("/") + 1);',
    to: "return f === k;",
    caughtBy: "test/turn.test.ts",
  },
  // ── rows and text ──
  {
    name: "rows: a segment one cell too wide is not cut",
    file: REPORT,
    from: "if (w > left) {",
    to: "if (w > left + 1) {",
    caughtBy: PROPERTIES,
  },
  {
    name: "rows: a fill of wide glyphs overflows (the bug the properties found)",
    file: REPORT,
    from: "out.push({ t: cells(glyph) === 1 ? glyph.repeat(left) : sliceCells(glyph.repeat(left), left), c: s.c });",
    to: "out.push({ t: glyph.repeat(left), c: s.c });",
    caughtBy: PROPERTIES,
  },
  {
    name: "text: invisible formatting characters survive cleaning",
    file: TEXT,
    from: '    .replace(INVISIBLE_CHARS, " ")\n',
    to: "",
    caughtBy: PROPERTIES,
  },
  {
    name: "text: fitText counts characters instead of what the wire pays",
    file: TEXT,
    from: "if (textCost(t) <= budgetChars) return t;",
    to: "if (t.length <= budgetChars) return t;",
    caughtBy: PROPERTIES,
  },
  {
    name: "redact: private key blocks are not scrubbed",
    file: TEXT,
    from: "  out = redactPrivateKeys(out);\n",
    to: "",
    caughtBy: "test/text.test.ts",
  },
  // ── the config editor and the host ──
  {
    name: "editor: a tier edit goes ahead on a file that changed since the editor loaded it",
    file: "src/host/configedit.ts",
    from: "!sameTierNames(effective, this.deps.cfg())",
    to: "false",
    caughtBy: "test/router.test.ts",
  },
  {
    name: "editor: undo discards a change made to the file behind its back",
    file: "src/host/configedit.ts",
    from: "snap.wrote !== undefined && JSON.stringify",
    to: "false && JSON.stringify",
    caughtBy: "test/router.test.ts",
  },
  {
    name: "host: harness prompts are classified in the TUI and RPC",
    file: "src/host/extension.ts",
    from: 'ctx.mode === "tui" || ctx.mode === "rpc"',
    to: "false",
    caughtBy: "test/router.test.ts",
  },
  {
    name: "config: a subagent mapping to something that is not a name is kept",
    file: "src/domain/config.ts",
    from: 'typeof target === "string" && target.trim()',
    to: "true",
    caughtBy: "test/steps.test.ts",
  },
  {
    name: "host: the router decides but never switches the session's model",
    file: "src/host/router.ts",
    from: "const ok = await this.pi.setModel(target);",
    to: "const ok = true;",
    caughtBy: "e2e/host.e2e.ts",
  },
  {
    name: "host: /router log reads a fixed tail and shows fewer decisions than asked for",
    file: "src/host/commands.ts",
    from: "if (decisions.length >= want || recs.length < limit) return { recs, decisions };",
    to: "return { recs, decisions };",
    caughtBy: "test/router.test.ts",
  },
  {
    name: "host: a feedback note is logged as typed, secrets included",
    file: "src/host/router.ts",
    from: "cleanText(redact(outcome.note), 500)",
    to: "outcome.note",
    caughtBy: "test/router.test.ts",
  },
  // ── config, codecs, files ──
  {
    name: "config: a path may name __proto__",
    file: CONFIG,
    from: 'if (!SAFE_KEY.test(p) || p === "__proto__" || p === "constructor" || p === "prototype")',
    to: "if (!SAFE_KEY.test(p))",
    caughtBy: PROPERTIES,
  },
  {
    name: "config: two tiers may differ only in case",
    file: CONFIG,
    from: "const of = taken.find((n) => n.toLowerCase() === lower);",
    to: "const of = taken.find((n) => n === lower);",
    caughtBy: "test/config.test.ts",
  },
  {
    name: "gateway: U+2028 is written raw into a line",
    file: "src/infra/gateway.ts",
    from: '    .replace(/\\u2028/g, "\\\\u2028")\n',
    to: "",
    caughtBy: PROPERTIES,
  },
  {
    name: "log codes: a candidate's rejection is matched without its space",
    file: "src/domain/codes.ts",
    from: "const rejected = REJECTIONS.find((r) => logged.endsWith(` (${r})`));",
    to: "const rejected = REJECTIONS.find((r) => logged.endsWith(`(${r})`));",
    caughtBy: PROPERTIES,
  },
  {
    name: "log: an outcome from an unknown source is taken",
    file: "src/domain/records.ts",
    from: " || !isOutcomeSource(r.source))",
    to: ")",
    caughtBy: "test/records.test.ts",
  },
  {
    name: "judge: a confidence above 1 is accepted",
    file: "src/domain/evaluator.ts",
    from: 'return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;',
    to: 'return typeof v === "number" && Number.isFinite(v) && v >= 0;',
    caughtBy: "test/evaluator.test.ts",
  },
  {
    name: "store: the log is never rotated",
    file: "src/infra/store.ts",
    from: "if (fs.statSync(file).size >= maxBytes) fs.renameSync(file, `${file}.1`);",
    to: "",
    caughtBy: "test/store.test.ts",
  },
];

const REPO = path.resolve(import.meta.dirname, "..");
/** What a test file needs around it to run. */
const COPIED = [
  "src",
  "test",
  "e2e",
  "scripts",
  "docs",
  "package.json",
  "tsconfig.json",
  "index.ts",
  "config.example.json",
];

function scratchCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autorouter-mutants-"));
  for (const name of COPIED) fs.cpSync(path.join(REPO, name), path.join(dir, name), { recursive: true });
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}

/** Whether `bun test <file>` passes in `dir`. */
function passes(dir: string, testFile: string): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  // Asynchronous, so several copies can run their tests at once.
  // The limit `bun run test` gives: six copies at once on a slow runner are slower still.
  const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", `./${testFile}`], {
    cwd: dir,
    // A fixed seed for the property tests: the same inputs for every fault, on every run.
    env: { ...process.env, BUN_BE_BUN: "1", FAST_CHECK_SEED: "20240601" },
    stdout: "ignore",
    stderr: "ignore",
  });
  void child.exited.then((code) => resolve(code === 0));
  return promise;
}

/**
 * Plants each fault in turn and runs the test file named with it. 0 when every fault is caught; what
 * was not, and what to do about it, goes to `say`.
 */
export async function plantFaults(faults: Fault[], say: (line: string) => void): Promise<number> {
  // The faults must still apply to the code as it is.
  const stale = faults.filter((f) => fs.readFileSync(path.join(REPO, f.file), "utf8").split(f.from).length !== 2);
  if (stale.length) {
    for (const f of stale)
      say(
        `STALE  ${f.name}\n       ${f.file} no longer holds this text exactly once:\n       ${f.from.split("\n")[0]}\n       The line changed. Restate the fault against the new code in scripts/mutants.ts (or drop it if the code it broke is gone).`,
      );
    return 1;
  }

  const workers = clamp(os.availableParallelism() - 1, 1, Math.min(6, faults.length));
  const dirs = Array.from({ length: workers }, scratchCopy);
  try {
    // A test file that fails without any fault would "catch" everything.
    const testFiles = [...new Set(faults.map((f) => f.caughtBy))];
    const clean = await Promise.all(
      testFiles.map((file, i) => {
        const dir = dirs[i % workers];
        if (dir === undefined) throw new Error(`no scratch copy for worker ${i % workers}`);
        return passes(dir, file);
      }),
    );
    const broken = testFiles.filter((_, i) => !clean[i]);
    if (broken.length) {
      say(`These test files fail before any fault is planted: ${broken.join(", ")}. Run bun test first.`);
      return 1;
    }

    const queue = [...faults];
    const survivors: Fault[] = [];
    await Promise.all(
      dirs.map(async (dir) => {
        for (let fault = queue.shift(); fault; fault = queue.shift()) {
          const file = path.join(dir, fault.file);
          const original = fs.readFileSync(file, "utf8");
          fs.writeFileSync(
            file,
            original.replace(fault.from, () => fault.to),
          );
          const survived = await passes(dir, fault.caughtBy);
          fs.writeFileSync(file, original);
          say(`${survived ? "MISSED" : "caught"}  ${fault.name}`);
          if (survived) survivors.push(fault);
        }
      }),
    );

    say(`\n${faults.length - survivors.length} of ${faults.length} faults caught`);
    for (const f of survivors)
      say(
        `\nMISSED  ${f.name}\n        ${f.caughtBy} passes with this fault in ${f.file}:\n        - ${f.from.split("\n")[0]}\n        + ${f.to.split("\n")[0] || "(removed)"}\n        The tests no longer notice this. Find the test that should (it was weakened or removed), or add one.`,
      );
    return survivors.length ? 1 : 0;
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const filter = process.argv[2];
  const faults = FAULTS.filter((f) => !filter || f.name.includes(filter) || f.file.includes(filter));
  if (!faults.length) {
    console.error(`no fault has "${filter}" in its name or file`);
    process.exit(2);
  }
  process.exit(await plantFaults(faults, (line) => console.log(line)));
}
