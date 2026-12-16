import { test } from "bun:test";
import { TIERS, cfgWith, defined, useSandbox } from "./helpers.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_CONFIG,
  getPath,
  parseCliValue,
  setPath,
  suggestKey,
  tierNameError,
  unknownKeyWarnings,
  unsetPath,
  validateConfig,
  warningText,
} from "../src/domain/config.ts";
import { configPath, loadConfig, readUserConfig, stateDir, writeUserConfig } from "../src/infra/configfile.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { THINKING_LEVELS } from "../src/domain/types.ts";
import { effectiveThinking } from "../src/domain/models.ts";

const box = useSandbox();

// ── config ──────────────────────────────────────────────────────────────────
test("default config validates cleanly", () => {
  const { warnings } = validateConfig(structuredClone(DEFAULT_CONFIG));
  assert.deepEqual(warnings, []);
});
test("bad tiers fall back to defaults; bad values clamp with warnings", () => {
  const { config, warnings } = validateConfig({
    tiers: [{ name: "only", model: "x" }],
    routing: { minConfidence: 3, defaultTier: "nope", onUncertain: "panic", skipPatterns: ["(", "^ok$"] },
  });
  assert.deepEqual(
    config.tiers.map((t) => t.name),
    TIERS,
  );
  assert.equal(config.routing.minConfidence, 1);
  assert.equal(config.routing.defaultTier, "standard");
  assert.equal(config.routing.onUncertain, "default");
  assert.deepEqual(config.routing.skipPatterns, ["^ok$"]);
  // Each warning names its setting; only the one that threw the tier list away is fatal.
  assert.deepEqual(
    warnings.map((w) => [w.path, w.fatal]),
    [
      ["tiers", true],
      ["routing.minConfidence", false],
      ["routing.onUncertain", false],
      ["routing.defaultTier", false],
      ["routing.skipPatterns[0]", false],
    ],
  );
  assert.equal(
    warningText(defined(warnings[1], "a second warning")),
    "routing.minConfidence: 3 out of range [0, 1], clamped to 1",
  );
});
test("custom tiers replace defaults; thinking validated", () => {
  const c = cfgWith({
    tiers: [
      { name: "fast", model: "a/b", thinking: "bogus" },
      { name: "deep", model: "c/d", thinking: "xhigh" },
    ],
    routing: { defaultTier: "deep" },
  });
  assert.deepEqual(
    c.tiers.map((t) => [t.name, t.thinking]),
    [
      ["fast", "default"],
      ["deep", "xhigh"],
    ],
  );
});
test("tier names: one rule for the config file and the editor (24 characters, case-insensitive, not reserved)", () => {
  const tier = (name: string) => ({ name, model: "auto" });
  const names = (list: string[]) => validateConfig({ tiers: list.map(tier) });
  const longest = "a".repeat(24);
  assert.deepEqual(
    names([longest, "b"]).config.tiers.map((t) => t.name),
    [longest, "b"],
  );
  // What the editor refuses, the file refuses too.
  const cases: Array<[string[], RegExp]> = [
    [["fast", "deep", "a".repeat(25)], /tiers\[2\]: missing\/invalid name, skipped/],
    [["fast", "deep", "Fast"], /tiers\[2\]: duplicate name "Fast", skipped/],
    [["fast", "deep", "constructor"], /tiers\[2\]: "constructor" is a reserved name, skipped/],
  ];
  for (const [list, warning] of cases) {
    const { config, warnings } = names(list);
    assert.deepEqual(
      config.tiers.map((t) => t.name),
      ["fast", "deep"],
    );
    assert.ok(
      warnings.some((w) => warning.test(warningText(w))),
      warnings.map(warningText).join(" | "),
    );
    const name = defined(list[2], "a third name");
    assert.notEqual(tierNameError(name, ["fast", "deep"]), undefined, `the editor refuses ${name} as well`);
  }
  assert.equal(tierNameError(longest, ["fast", "deep"]), undefined);
  // Case is ignored both ways round: the capital may be in the name already taken.
  assert.match(tierNameError("fast", ["Fast", "deep"]) ?? "", /"Fast" already exists/);
  assert.deepEqual(
    names(["Fast", "deep", "fast"]).config.tiers.map((t) => t.name),
    ["Fast", "deep"],
  );
});
test("thinking levels: every level in the one list validates; unknown model efforts are never handed on", () => {
  for (const level of THINKING_LEVELS) {
    const c = cfgWith({
      tiers: [
        { name: "a", model: "auto", thinking: level },
        { name: "b", model: "auto" },
      ],
      routing: { defaultTier: "a" },
    });
    assert.equal(c.tiers[0]?.thinking, level);
  }
  const odd: CatalogModel = {
    provider: "p",
    id: "odd",
    reasoning: true,
    thinking: { efforts: ["turbo"], requiresEffort: true },
  };
  assert.equal(effectiveThinking("high", odd), "high", "no effort the router knows: the level stays as configured");
  assert.equal(effectiveThinking("off", odd), "off");
  const mixed: CatalogModel = {
    provider: "p",
    id: "mixed",
    reasoning: true,
    thinking: { efforts: ["turbo", "low", "max"] },
  };
  assert.equal(effectiveThinking("high", mixed), "max", "snaps among the efforts the router knows");
});
test("config defaults have one source: every numeric setting falls back to its DEFAULT_CONFIG value", () => {
  const paths: string[] = [];
  const walk = (value: unknown, at: string): void => {
    if (typeof value === "number") paths.push(at);
    else if (value !== null && typeof value === "object" && !Array.isArray(value))
      for (const [k, v] of Object.entries(value)) walk(v, at ? `${at}.${k}` : k);
  };
  walk(DEFAULT_CONFIG, "");
  assert.ok(paths.length >= 25, `found ${paths.length} numeric settings`);
  for (const p of paths) {
    const raw: Record<string, unknown> = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
    setPath(raw, p, "not a number");
    const { config, warnings } = validateConfig(raw);
    assert.equal(getPath(config, p), getPath(DEFAULT_CONFIG, p), `${p} falls back to its default`);
    assert.ok(
      warnings.some((w) => w.path === p && w.message.startsWith("expected number")),
      `${p}: ${warnings.map(warningText).join(" | ")}`,
    );
  }
});
test("loadConfig tolerates broken JSON and honors OMP_AUTOROUTER_DISABLED", () => {
  const f = path.join(box.dir, "broken.json");
  fs.writeFileSync(f, "{nope");
  const r = loadConfig(f, {});
  assert.equal(r.config.enabled, true);
  assert.match(r.warnings[0]?.message ?? "", /using defaults/);
  assert.equal(loadConfig(f, { OMP_AUTOROUTER_DISABLED: "1" }).config.enabled, false);
  assert.equal(loadConfig(f, { OMP_AUTOROUTER_DISABLED: "0" }).config.enabled, true);
});
test("a named profile with its own autorouter.json routes with it; without one it shares the user's", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autorouter-profile-"));
  const home = { XDG_CONFIG_HOME: path.join(dir, "config"), XDG_STATE_HOME: path.join(dir, "state") };
  const shared = [path.join(dir, "config", "omp-autorouter", "config.json"), path.join(dir, "state", "omp-autorouter")];
  const agent = path.join(dir, "profiles", "work", "agent");
  fs.mkdirSync(agent, { recursive: true });
  const paths = (env: NodeJS.ProcessEnv): string[] => [configPath(env), stateDir(env)];
  const profile = { ...home, OMP_PROFILE: "work", PI_CODING_AGENT_DIR: agent };

  assert.deepEqual(paths(profile), shared, "a profile without the file shares the user's");
  fs.writeFileSync(path.join(agent, "autorouter.json"), "{}");
  assert.deepEqual(paths(profile), [path.join(agent, "autorouter.json"), path.join(agent, "autorouter-state")]);
  assert.deepEqual(
    paths({ ...home, PI_CODING_AGENT_DIR: agent }),
    shared,
    "no named profile: the agent directory is not consulted",
  );
  assert.deepEqual(
    paths({ ...profile, OMP_AUTOROUTER_CONFIG: "/x/c.json", OMP_AUTOROUTER_STATE: "/x/s" }),
    ["/x/c.json", "/x/s"],
    "the variables still win",
  );
  fs.rmSync(dir, { recursive: true });
});

test("setPath refuses prototype pollution", () => {
  assert.throws(() => setPath({}, "__proto__.x", 1));
  const o: Record<string, unknown> = {};
  setPath(o, "routing.minConfidence", 0.6);
  assert.deepEqual(o, { routing: { minConfidence: 0.6 } });
});
test("evaluator.omp.timeoutMs has a floor: 0 does not mean no deadline", () => {
  const { config, warnings } = validateConfig({ evaluator: { omp: { timeoutMs: 0 } } });
  assert.equal(config.evaluator.omp.timeoutMs, 250);
  assert.ok(
    warnings.some((w) => /timeoutMs: 0 out of range \[250, 25000\], clamped to 250/.test(warningText(w))),
    warnings.map(warningText).join("|"),
  );
});
test("config: a section of the wrong type falls back to its defaults with a warning, never a throw", () => {
  const file = box.configFile;
  const cases: Array<[unknown, string]> = [
    [{ routing: null }, "routing"],
    [{ evaluator: 5 }, "evaluator"],
    [{ evaluator: { omp: null } }, "evaluator.omp"],
    [{ evaluator: { cache: "x" } }, "evaluator.cache"],
    [{ learning: "x" }, "learning"],
    [{ models: [] }, "models"],
    [{ circuitBreaker: null }, "circuitBreaker"],
    [{ logging: 1 }, "logging"],
    [{ backtest: false }, "backtest"],
    [{ routing: { routeSubagents: true } }, "routing.routeSubagents"],
  ];
  for (const [body, section] of cases) {
    fs.writeFileSync(file, JSON.stringify(body));
    const { config, warnings } = loadConfig(file, {});
    assert.ok(
      warnings.some((w) => w.fatal && w.path === section && w.message === "expected an object, using defaults"),
      `${JSON.stringify(body)} → ${warnings.map(warningText).join(" | ")}`,
    );
    assert.deepEqual(
      config,
      validateConfig(structuredClone(DEFAULT_CONFIG)).config,
      `${JSON.stringify(body)} loads as the defaults`,
    );
  }
  // the rest of a file with one bad section still applies
  fs.writeFileSync(file, JSON.stringify({ routing: null, learning: { minSamples: 9 }, tiers: "nope" }));
  const mixed = loadConfig(file, {});
  assert.equal(mixed.config.learning.minSamples, 9);
  assert.equal(mixed.config.routing.minConfidence, DEFAULT_CONFIG.routing.minConfidence);
  assert.equal(mixed.config.tiers.length, DEFAULT_CONFIG.tiers.length);
  // not an object at all, and not JSON at all
  for (const text of ["[]", "null", "7", "{ broken"]) {
    fs.writeFileSync(file, text);
    const r = loadConfig(file, {});
    assert.equal(r.config.routing.defaultTier, "standard", text);
    assert.ok(
      r.warnings.some((x) => x.message.includes("using defaults")),
      text,
    );
  }
});
test("config paths: list containers are made from the next segment; unset closes gaps and ignores inherited keys", () => {
  const o: Record<string, unknown> = {};
  setPath(o, "tiers.0.thinking", "high");
  assert.equal(Array.isArray(o.tiers), true, "tiers is a list");
  assert.deepEqual(JSON.parse(JSON.stringify(o)), { tiers: [{ thinking: "high" }] }, "the value survives JSON");
  setPath(o, "routing.routeSubagents.byRole.task", "x/y");
  assert.deepEqual(o.routing, { routeSubagents: { byRole: { task: "x/y" } } });
  setPath(o, "a.1", "x");
  assert.equal(
    Array.isArray(o.a) && (o.a as unknown[])[1],
    "x",
    "a numeric last segment under a missing parent makes a list",
  );
  const list = { tiers: [{ n: "a" }, { n: "b" }, { n: "c" }] };
  assert.equal(unsetPath(list, "tiers.1"), true);
  assert.deepEqual(list.tiers, [{ n: "a" }, { n: "c" }], "no null hole");
  assert.equal(unsetPath({ a: 1 }, "toString"), false, "inherited keys are not removed");
  assert.equal(unsetPath({ a: { b: 1 } }, "a.b.c"), false);
  assert.equal(unsetPath({}, "constructor.name".replace("constructor", "x")), false);
  assert.throws(() => setPath({}, "a.__proto__.x", 1), /invalid path segment/);
});
test("config file writes keep a symlink, the file's mode, and are private when new", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-cfg-"));
  const real = path.join(dir, "dotfiles", "router.json");
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, "{}\n", { mode: 0o644 });
  const link = path.join(dir, "config.json");
  fs.symlinkSync(real, link);
  writeUserConfig(link, { enabled: false });
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the link is still a link");
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { enabled: false }, "the file it points to was updated");
  assert.equal(fs.statSync(real).mode & 0o777, 0o644, "an existing file keeps its mode");
  const fresh = path.join(dir, "new", "config.json");
  writeUserConfig(fresh, { a: 1 });
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(fresh)).mode & 0o777, 0o700);
  assert.deepEqual(readUserConfig(fresh), { a: 1 });
  assert.equal(
    fs.readdirSync(path.dirname(fresh)).some((f) => f.endsWith(".tmp")),
    false,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
test("unknown settings warn with a did-you-mean hint; the defaults and the example config are clean", () => {
  assert.deepEqual(unknownKeyWarnings(DEFAULT_CONFIG), []);
  assert.deepEqual(
    unknownKeyWarnings(JSON.parse(fs.readFileSync(new URL("../config.example.json", import.meta.url), "utf8"))),
    [],
  );
  const w = unknownKeyWarnings({
    enabeld: true,
    routing: {
      minConfidance: 0.6,
      routeSubagents: { byRole: { anything: "goes" }, byAgentName: { x: "y" }, enabld: true },
    },
    evaluator: { omp: { timeoutMS: 100 }, backend: "old" },
    tiers: [{ name: "a", model: "auto", critera: "x", select: { prefr: "best" } }],
    zzzzzzzz: 1,
  });
  assert.deepEqual(w.map(warningText), [
    'enabeld: unknown setting, ignored (did you mean "enabled"?)',
    'routing.minConfidance: unknown setting, ignored (did you mean "minConfidence"?)',
    'routing.routeSubagents.enabld: unknown setting, ignored (did you mean "enabled"?)',
    'evaluator.omp.timeoutMS: unknown setting, ignored (did you mean "timeoutMs"?)',
    "evaluator.backend: unknown setting, ignored",
    'tiers[0].critera: unknown setting, ignored (did you mean "criteria"?)',
    'tiers[0].select.prefr: unknown setting, ignored (did you mean "prefer"?)',
    "zzzzzzzz: unknown setting, ignored",
  ]);
  assert.equal(suggestKey("confidenceTreshold", ["minConfidence", "confidenceThreshold"]), "confidenceThreshold");
  assert.equal(suggestKey("completelyDifferent", ["enabled", "routing"]), undefined);
  // through the loader, and through validateConfig for the editor's per-section filter
  fs.writeFileSync(box.configFile, JSON.stringify({ routing: { minConfidance: 0.9 } }));
  const loaded = loadConfig(box.configFile, {});
  assert.ok(loaded.warnings.some((x) => x.path === "routing.minConfidance" && x.message.startsWith("unknown setting")));
  assert.equal(loaded.config.routing.minConfidence, 0.5, "the typo did not change the setting");
  assert.deepEqual(validateConfig(DEFAULT_CONFIG).warnings, []);
});
test("parseCliValue: JSON when it parses, the raw text otherwise", () => {
  assert.deepEqual(
    [
      "0.6",
      "true",
      "null",
      '["a","b"]',
      '{"x":1}',
      '"quoted"',
      "auto",
      "@slow",
      "provider/model",
      "  7  ",
      "",
      "1e3",
      "nan",
    ].map(parseCliValue),
    [0.6, true, null, ["a", "b"], { x: 1 }, "quoted", "auto", "@slow", "provider/model", 7, "", 1000, "nan"],
  );
});
test("validateConfig takes whatever a config file parsed to: not an object means the defaults", () => {
  for (const content of [null, 5, "tiers", true, [], [{ tiers: [] }]]) {
    const { config, warnings } = validateConfig(content);
    assert.deepEqual(config, validateConfig({}).config, JSON.stringify(content));
    assert.deepEqual(warnings.map(warningText), ["the config is not a JSON object, using the defaults"]);
  }
});
