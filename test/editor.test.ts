import { test } from "bun:test";
import { CATALOG, SAVED, cellW, cfgWith, defined, facade, flush, key, lcg, mockHost, useSandbox } from "./helpers.ts";
import type { FakeContext } from "./helpers.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import type { ChangeResult, ConfigChange } from "../src/domain/config.ts";
import { DEFAULT_CONFIG, validateConfig, warningText } from "../src/domain/config.ts";
import { loadConfig, readUserConfig } from "../src/infra/configfile.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { RouterCommands } from "../src/host/commands.ts";
import { Autorouter } from "../src/host/router.ts";
import { ConfigUi, guardView } from "../src/view/configui.ts";
import type { Env, Nav } from "../src/view/configfsm.ts";
import { escapesToClose, initialNav, parseKey, reduce, reduceMouse, tokenize } from "../src/view/configfsm.ts";
import type { ConfigUiHost, GuardedView } from "../src/view/configui.ts";
import { graphemes } from "../src/view/report.ts";
import { errorMessage } from "../src/domain/textutil.ts";

const box = useSandbox();
/** The `/router` commands of a router. */
const commands = (router: Autorouter<CatalogModel>) => new RouterCommands(router);
/** The first line of a rendered screen: the breadcrumb. */
const head = (lines: string[]) => defined(lines[0], "a title row");
/** A random element, drawn with `rnd()` in [0, 1). */
const pick = <T>(items: readonly T[], rnd: () => number) => defined(items[Math.floor(rnd() * items.length)], "a pick");

const ALL_KEYS = [
  "\x1b[A",
  "\x1b[B",
  "\x1b[C",
  "\x1b[D",
  "\x1bOA",
  "\x1b[1;5C",
  "\r",
  "\x1b",
  "\t",
  "\x1b[Z",
  "\x7f",
  "\x1b[3~",
  "\x1b[5~",
  "\x1b[6~",
  "\x1b[H",
  "\x1b[F",
  " ",
  "q",
  "a",
  "/",
  "\x1b[200~",
  "\x1b[?9999z",
  "\x00",
  "\x15",
  "\x1a",
  "u",
  "\x1b[122;5u",
  "y",
  "n",
  "1",
  "日",
  "🔍",
  "\x1b[200~paste\ntext\x1b[201~",
  "\x1bb",
  "\x1b[113;3u",
];
function stubEnv(sections: number, itemCounts: number[], specCount: (q: string) => number, canUndo = true): Env {
  return {
    canUndo: () => canUndo,
    sections: () => sections,
    items: (nav) =>
      Array.from({ length: defined(itemCounts[nav.section % itemCounts.length], "an item count") }, (_, i) =>
        i % 4 === 0
          ? { enter: { type: "openPicker" as const } }
          : i % 4 === 3
            ? { enter: { type: "openEditor" as const, text: "hello", purpose: "criteria" as const } }
            : i % 4 === 2
              ? { enter: { type: "openConfirm" as const } }
              : i % 4 === 1
                ? { adjust: () => ({ type: "change" as const, change: { kind: "unset" as const, path: "x" } }) }
                : {},
      ),
    pickerSpecs: (nav) => Array.from({ length: specCount(nav.picker.query) }, (_, i) => `p/m${i}`),
    chain: () => ["auto"],
    tierIndex: (nav) => (nav.section < 3 ? nav.section : undefined),
    checkText: (_p, text) => (text === "taken" ? "exists" : undefined),
  };
}
function mouseUi() {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const cfg = validateConfig({}).config;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  const changes: ConfigChange[] = [];
  const state = { closed: false, width: 100 };
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade,
      currentKey: () => "local/qwen",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => (changes.push(c), SAVED),
    },
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: state.width, rows: 40 }),
      requestRender: () => {},
      close: () => {
        state.closed = true;
      },
    },
  );
  const screen = () => ui.render(state.width);
  /** Press the mouse on the first panel row (below the title) that contains `text`. */
  const click = (text: string, button = "left") => {
    const rows = screen();
    const row = rows.findIndex((r, i) => i > 0 && r.includes(text));
    assert.ok(row > 0, `no row with "${text}" in:\n${rows.join("\n")}`);
    const line = defined(rows[row], "the row with the text");
    ui.handleMouse({ row, col: [...line.slice(0, line.indexOf(text))].length, button, action: "press" });
  };
  const crumb = () => head(screen());
  return { ui, changes, state, screen, click, crumb };
}
/** An editor over the default config with a stub host; `over` replaces host members. */
function editorWith(over: Partial<ConfigUiHost>, onRender: (ui: ConfigUi) => void = () => {}) {
  const cfg = cfgWith({});
  const state = { closed: false };
  const host: ConfigUiHost = {
    cfg: () => cfg,
    catalog: () => CATALOG,
    facade: () => facade(),
    currentKey: () => "local/qwen",
    judges: () => Promise.resolve([]),
    judgeStatus: () => ({}),
    apply: () => SAVED,
    undo: () => undefined,
    undoDepth: () => 0,
    ...over,
  };
  // The undo depth follows the saved changes, as the real host reports it.
  let written = 0;
  const inner = host.apply.bind(host);
  host.apply = (c) => {
    const result = inner(c);
    if (result.status === "saved") written++;
    return result;
  };
  if (!over.undoDepth) host.undoDepth = () => written;
  const ui: ConfigUi = new ConfigUi(
    host,
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: 100, rows: 40 }),
      requestRender: () => onRender(ui),
      close: () => {
        state.closed = true;
      },
    },
  );
  return { ui, state, screen: () => ui.render(100).join("\n") };
}
test("config UI: keys edit tiers, pool and policy through the host and stay within width", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const cfg = validateConfig({}).config;
  const changes: ConfigChange[] = [];
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  let closed = false;
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade,
      currentKey: () => "local/qwen",
      judges: () => Promise.resolve([{ id: "typesafe/jev-1", api: "typesafe" }]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => {
        changes.push(c);
        return SAVED;
      },
    },
    { fg: (_t: string, s: string) => s },
    {
      size: () => ({ columns: 100, rows: 40 }),
      requestRender: () => {},
      close: () => {
        closed = true;
      },
    },
  );
  const press = (...keys: string[]) => keys.forEach((k) => ui.handleInput(k));
  assert.equal(parseKey("\x1b[B").name, "down");
  assert.equal(parseKey("x").char, "x");
  // tier 0, right pane, Thinking row (2nd), → cycles the level
  press("\r", "\x1b[B", "\x1b[B", "\x1b[C");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { thinking: "minimal" } });
  // Model row: Enter opens the picker; type to filter; Enter pins the highlighted model
  press("\x1b[A", "\x1b[A", "\r", ..."local/q", "\r");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["local/qwen"] } });
  // Tab in the picker appends a fallback; Backspace on the Model row resets to the default chain
  press("\r", ..."local/q", "\t");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["auto", "local/qwen"] } });
  press("\x1b", "\x7f");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["auto"] } });
  for (const w of [30, 64, 100])
    for (const line of ui.render(w)) assert.ok(cellW(line) <= w, `ui row too wide at ${w}`);
  // Esc returns to the section list; the Policy group steps minConfidence
  press("\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r", "\x1b[C");
  assert.deepEqual(changes.at(-1), { kind: "set", path: "routing.minConfidence", value: 0.55 });
  press("\x1b", "\x1b");
  assert.ok(closed);
});
test("config UI: a tier that resolves to nothing says what became of each candidate", () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  defined(cfg.tiers[0], "tier 0").model = ["ghost/model", "@missing"];
  const ui = new ConfigUi(
    {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => ({ list: () => CATALOG, resolve: () => undefined }),
      currentKey: () => "local/qwen",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: () => SAVED,
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  ui.handleInput("\r");
  assert.match(
    ui.render(100).join("\n"),
    /resolves to nothing\s+ghost\/model \(unavailable\), @missing \(unavailable\)/,
  );
});
test("config navigation: tokenizer splits chunks; keys parse; modified arrows are arrows", () => {
  assert.deepEqual(tokenize("ab\x1b[B\r\x1b"), ["a", "b", "\x1b[B", "\r", "\x1b"]);
  assert.equal(parseKey("\x1b[1;5A").name, "up");
  assert.equal(parseKey("\x1bOD").name, "left");
  assert.equal(parseKey("x").char, "x");
  assert.equal(parseKey("\x1b[?9999z").name, "other");
});
test("config navigation: kitty-protocol and modifyOtherKeys encodings parse like the plain keys", () => {
  const cases: Array<[string, string, string?]> = [
    ["\x1b[27u", "esc"],
    ["\x1b[27;1u", "esc"],
    ["\x1b[27;1:1u", "esc"],
    ["\x1b[27;1:2u", "esc"],
    ["\x1b[27;1:3u", "other"],
    ["\x1b[27;1;27~", "esc"],
    ["\x1b[13u", "enter"],
    ["\x1b[57414u", "enter"],
    ["\x1b[9u", "tab"],
    ["\x1b[9;2u", "backtab"],
    ["\x1b[127u", "backspace"],
    ["\x1b[99;5u", "ctrl-c"],
    ["\x1b[117;5u", "ctrl-u"],
    ["\x1b[113u", "char", "q"],
    ["\x1b[97;2u", "char", "A"],
    ["\x1b[32u", "char", " "],
    ["\x1b[1;1A", "up"],
    ["\x1b[1;1:1B", "down"],
    ["\x1b[1;1:3B", "other"],
    ["\x1b[1;5D", "left"],
    ["\x1b[3;1~", "delete"],
    ["\x1b[5;1:1~", "pageup"],
    ["\x1b[57358u", "other"],
  ];
  for (const [seq, name, char] of cases) {
    const k = parseKey(seq);
    assert.equal(k.name, name, `${JSON.stringify(seq)} → ${k.name}`);
    if (char) assert.equal(k.char, char);
  }
  assert.deepEqual(tokenize("\x1b[27;1:1u\x1b[27;1:3u"), ["\x1b[27;1:1u", "\x1b[27;1:3u"]);
});
test("config UI: Esc backs out level by level, in every keyboard encoding", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const cfg = validateConfig({}).config;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  const encodings: Record<string, { esc: string; enter: string }> = {
    legacy: { esc: "\x1b", enter: "\r" },
    kitty: { esc: "\x1b[27u", enter: "\x1b[13u" },
    kittyEvents: { esc: "\x1b[27;1:1u\x1b[27;1:3u", enter: "\x1b[13;1:1u\x1b[13;1:3u" },
    modifyOtherKeys: { esc: "\x1b[27;1;27~", enter: "\x1b[27;1;13~" },
  };
  for (const [name, k] of Object.entries(encodings)) {
    let closed = false;
    const ui = new ConfigUi(
      {
        cfg: () => cfg,
        catalog: () => CATALOG,
        facade: () => facade,
        currentKey: () => "local/qwen",
        judges: () => Promise.resolve([]),
        judgeStatus: () => ({}),
        undo: () => undefined,
        undoDepth: () => 0,
        apply: () => SAVED,
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows: 30 }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const crumb = () => head(ui.render(100));
    assert.match(crumb(), /Router models/, name);
    ui.handleInput(k.enter); // sections → items
    assert.match(crumb(), /Router › simple/, name);
    ui.handleInput(k.enter); // Model → picker
    assert.match(crumb(), /simple › Model/, name);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router › simple/, `${name}: Esc leaves the picker`);
    ui.handleInput("\x1b[B" + k.enter); // Criteria → editor
    assert.match(crumb(), /simple › Criteria/, name);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router › simple/, `${name}: Esc leaves the editor`);
    ui.handleInput(k.esc);
    assert.match(crumb(), /Router models/, `${name}: Esc leaves the settings`);
    assert.equal(closed, false, name);
    ui.handleInput(k.esc);
    assert.equal(closed, true, `${name}: Esc closes the section list`);
  }
});
test("config navigation: from any reachable state, at most three Esc presses close the editor", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const rnd = lcg(seed);
    const env = stubEnv(1 + Math.floor(rnd() * 7), [0, 1, 7, 3], (q) => (q.length > 2 ? 0 : 12));
    let nav: Nav = initialNav();
    const trace: string[] = [];
    let closed = false;
    for (let i = 0; i < 60 && !closed; i++) {
      const key = pick(ALL_KEYS, rnd);
      trace.push(JSON.stringify(key));
      for (const tok of tokenize(key)) {
        const r = reduce(nav, parseKey(tok), env);
        nav = r.nav;
        closed = closed || r.effects.some((e) => e.type === "close");
        const items = env.items(nav).length;
        assert.ok(
          nav.section >= 0 && nav.section < env.sections(),
          `section out of range (seed ${seed}: ${trace.join(" ")})`,
        );
        assert.ok(
          nav.item >= 0 && nav.item < Math.max(1, items),
          `item out of range (seed ${seed}: ${trace.join(" ")})`,
        );
        assert.ok(
          nav.picker.cursor >= 0 && nav.picker.cursor < Math.max(1, env.pickerSpecs(nav).length),
          `picker cursor out of range (seed ${seed}: ${trace.join(" ")})`,
        );
      }
    }
    if (closed) continue;
    const budget = escapesToClose(nav);
    assert.ok(budget <= 3);
    let presses = 0;
    while (!closed && presses < 3) {
      const r = reduce(nav, { name: "esc" }, env);
      closed = r.effects.some((e) => e.type === "close");
      nav = r.nav;
      presses++;
    }
    assert.ok(
      closed && presses === budget,
      `Esc did not close within ${budget} presses (seed ${seed}: ${trace.join(" ")})`,
    );
  }
});
test("config navigation: Esc pops exactly one level; ← backs out when nothing adjusts; Ctrl+C closes anywhere", () => {
  const env = stubEnv(4, [3], () => 5);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  let nav = initialNav();
  nav = press(nav, "enter").nav;
  assert.equal(nav.focus, "items");
  nav = press(nav, "enter").nav; // item 0 opens the picker
  assert.equal(nav.focus, "picker");
  nav = press(nav, "char", "z").nav;
  assert.equal(nav.picker.query, "z");
  nav = press(nav, "left").nav; // query not empty: ← does nothing, backspace edits
  assert.equal(nav.focus, "picker");
  nav = press(nav, "backspace").nav;
  nav = press(nav, "backspace").nav; // empty query: ⌫ goes back
  assert.equal(nav.focus, "items");
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav; // item 2 has no actions
  nav = press(nav, "left").nav;
  assert.equal(nav.focus, "sections");
  assert.ok(press(nav, "esc").effects.some((e) => e.type === "close"));
  const deep = reduce(
    reduce(reduce(initialNav(), { name: "enter" }, env).nav, { name: "enter" }, env).nav,
    { name: "ctrl-c" },
    env,
  );
  assert.deepEqual(deep.effects, [{ type: "close" }]);
});
test("config navigation: criteria editor edits in place, saves on Enter, cancels on Esc, refuses empty text", () => {
  const env = stubEnv(4, [4], () => 1);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  let nav = initialNav();
  nav = press(nav, "enter").nav;
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav;
  nav = press(nav, "down").nav; // item 3 opens the editor with "hello"
  nav = press(nav, "enter").nav;
  assert.deepEqual([nav.focus, nav.editor], ["editor", { text: "hello", cursor: 5, purpose: "criteria" }]);
  nav = press(nav, "left").nav;
  nav = press(nav, "backspace").nav; // hel|o
  nav = press(nav, "char", "X").nav;
  assert.deepEqual(nav.editor, { text: "helXo", cursor: 4, purpose: "criteria" });
  const saved = press(nav, "enter");
  assert.deepEqual(saved.effects, [
    { type: "change", change: { kind: "tier", index: 0, patch: { criteria: "helXo" } } },
  ]);
  assert.equal(saved.nav.focus, "items");
  assert.deepEqual(press(press(nav, "ctrl-u").nav, "enter").effects, [], "empty text is not saved");
  assert.equal(press(press(nav, "ctrl-u").nav, "enter").nav.focus, "editor");
  const cancelled = press(nav, "esc");
  assert.deepEqual([cancelled.effects, cancelled.nav.focus], [[], "items"]);
  assert.equal(escapesToClose(nav), 3);
});
test("config mouse: click a tier, step and cycle settings, right-click steps back, wheel scrolls", () => {
  const { ui, changes, click, crumb, screen } = mouseUi();
  click("standard");
  assert.match(crumb(), /Router › standard/);
  click("Thinking"); // enter-able: cycles the level
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { thinking: "medium" } });
  click("Max cost"); // adjust-only: steps up
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { select: { maxCost: 1 } } });
  click("Max cost", "right");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 1, patch: { select: { maxCost: 0 } } });
  const n = changes.length;
  click("Model ", "right"); // nothing to step down: no change, no back-out
  assert.equal(changes.length, n);
  assert.match(crumb(), /Router › standard/);
  ui.handleMouse({ row: 5, col: 40, button: "wheel-down", action: "press" });
  assert.ok(
    screen().some((r) => r.includes("❯ Criteria")),
    "wheel moved the cursor down one item",
  );
  ui.handleMouse({ row: 5, col: 40, button: "left", action: "release" });
  assert.equal(changes.length, n, "releases are ignored");
  click("Policy"); // another section: left pane switches
  assert.match(crumb(), /Router › Policy/);
});
test("config mouse: picker entries pin on click; clicking a section or the title leaves picker and editor", () => {
  const { changes, click, crumb } = mouseUi();
  click("simple");
  click("Model ");
  assert.match(crumb(), /simple › Model/);
  click("local/qwen ");
  assert.deepEqual(changes.at(-1), { kind: "tier", index: 0, patch: { model: ["local/qwen"] } });
  assert.match(crumb(), /Router › simple/);
  click("Criteria");
  assert.match(crumb(), /simple › Criteria/);
  click("complex"); // a section click cancels the editor
  assert.match(crumb(), /Router › complex/);
  click("Model ");
  click("standard"); // leaves the picker via the section list
  assert.match(crumb(), /Router › standard/);
});
test("config mouse: title click goes back one level and is a no-op on the section list; narrow layout works", () => {
  const { ui, click, crumb, state, screen } = mouseUi();
  const title = () => ui.handleMouse({ row: 0, col: 4, button: "left", action: "press" });
  title();
  assert.match(crumb(), /Router models/);
  assert.equal(state.closed, false, "title click never closes");
  click("simple");
  click("Model ");
  title();
  assert.match(crumb(), /Router › simple/);
  title();
  assert.match(crumb(), /Router models/);
  state.width = 40; // one pane at a time
  assert.ok(
    screen().some((r) => r.includes("Model pool")),
    "narrow shows the section list first",
  );
  click("complex");
  assert.match(crumb(), /Router › complex/);
  for (const row of screen()) assert.ok(cellW(row) <= 40);
});
test("config mouse: reducer ignores out-of-range targets and unknown buttons", () => {
  const env = stubEnv(4, [3], () => 2);
  const nav = initialNav();
  for (const target of [
    { t: "section" as const, index: 9 },
    { t: "item" as const, index: 9 },
    { t: "entry" as const, index: 0 },
    undefined,
  ]) {
    const r = reduceMouse(nav, { button: "left", target }, env);
    assert.deepEqual(r.effects, []);
    assert.equal(r.nav.focus === "picker" || r.nav.focus === "editor", false);
  }
  assert.deepEqual(reduceMouse(nav, { button: "middle", target: { t: "section", index: 1 } }, env).nav, nav);
});
test("config navigation: rename/new-tier editors refuse bad names; delete asks first and Esc/n cancel", () => {
  const env = stubEnv(4, [4], () => 1);
  const press = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env);
  const typeText = (nav: Nav, s: string) => [...s].reduce((n, ch) => press(n, "char", ch).nav, nav);
  const base: Nav = { ...initialNav(), focus: "editor", editor: { text: "", cursor: 0, purpose: "rename" } };
  assert.deepEqual(press(typeText(base, "taken"), "enter").effects, [], "taken name stays in the editor");
  assert.equal(press(typeText(base, "taken"), "enter").nav.focus, "editor");
  const ok = press(typeText(base, "mid"), "enter");
  assert.deepEqual(ok.effects, [{ type: "change", change: { kind: "renameTier", index: 0, name: "mid" } }]);
  const fresh = press(
    typeText({ ...base, section: 3, editor: { ...base.editor, purpose: "newTier" } }, "big"),
    "enter",
  );
  assert.deepEqual(fresh.effects, [{ type: "change", change: { kind: "addTier", name: "big" } }]);
  const confirm: Nav = { ...initialNav(), focus: "confirm" };
  assert.deepEqual(press(confirm, "enter").effects, [], "default choice is Cancel");
  assert.equal(press(confirm, "enter").nav.focus, "items");
  assert.deepEqual(press(confirm, "char", "y").effects, [{ type: "change", change: { kind: "deleteTier", index: 0 } }]);
  assert.deepEqual(press(press(confirm, "down").nav, "enter").effects, [
    { type: "change", change: { kind: "deleteTier", index: 0 } },
  ]);
  for (const k of [["esc"], ["char", "n"]] as const)
    assert.deepEqual([press(confirm, k[0], k[1]).effects, press(confirm, k[0], k[1]).nav.focus], [[], "items"]);
  assert.equal(escapesToClose(confirm), 3);
  assert.deepEqual(reduceMouse(confirm, { button: "left", target: { t: "entry", index: 1 } }, env).effects, [
    { type: "change", change: { kind: "deleteTier", index: 0 } },
  ]);
});
test("config UI: create, rename, reorder and delete a tier with keys and the mouse", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  const names = () => router.cfg.tiers.map((x) => x.name);
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => undefined,
      undoDepth: () => 0,
      apply: (c) => router.config.apply(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const crumb = () => head(ui.render(100));
  const type = (s: string) => ui.handleInput(s);
  const downs = (n: number) => type("\x1b[B".repeat(n));
  const clickText = (text: string) => {
    const rows = ui.render(100);
    const row = rows.findIndex((r, i) => i > 0 && r.includes(text));
    assert.ok(row > 0, `no row "${text}"`);
    ui.handleMouse({
      row,
      col: defined(rows[row], "the row with the text").indexOf(text),
      button: "left",
      action: "press",
    });
  };
  downs(3); // the "New tier" section
  type("\r");
  assert.match(crumb(), /New tier/);
  type("\r"); // Create → name editor
  assert.match(crumb(), /New tier › Name/);
  type("taken-name!\r"); // invalid character: refused, still editing
  assert.match(crumb(), /New tier › Name/);
  type("\x15fast\r");
  assert.deepEqual(names(), ["simple", "standard", "complex", "fast"]);
  assert.match(crumb(), /Router › fast/, "the cursor follows the new tier");
  assert.ok(
    ui.render(100).some((r) => r.includes("❯ Criteria")),
    "lands on its Criteria row",
  );
  // Rename via the Name row
  downs(6);
  assert.ok(ui.render(100).some((r) => r.includes("❯ Name")));
  type("\r\x15quick\r");
  assert.deepEqual(names(), ["simple", "standard", "complex", "quick"]);
  // Rank: ← moves it down one
  downs(1);
  type("\x1b[D");
  assert.deepEqual(names(), ["simple", "standard", "quick", "complex"]);
  assert.match(crumb(), /Router › quick/, "cursor stays on the moved tier");
  // Delete: Enter on the Delete row asks; Esc cancels; confirming with a click deletes
  downs(1);
  type("\r");
  assert.match(crumb(), /quick › Delete/);
  type("\x1b");
  assert.equal(names().length, 4);
  type("\r");
  clickText("   Delete tier");
  assert.deepEqual(names(), ["simple", "standard", "complex"]);
  assert.match(crumb(), /Router models/, "back on the section list after a delete");
});
test("config navigation: ⌃Z undoes everywhere, plain u only where letters are not text", () => {
  const env = stubEnv(4, [4], () => 3);
  const undo = [{ type: "undo" }];
  for (const focus of ["sections", "items"] as const) {
    assert.deepEqual(reduce({ ...initialNav(), focus }, { name: "char", char: "u" }, env).effects, undo);
    assert.deepEqual(reduce({ ...initialNav(), focus }, { name: "ctrl-z" }, env).effects, undo);
  }
  for (const focus of ["picker", "editor", "confirm"] as const) {
    const nav: Nav = { ...initialNav(), focus };
    assert.deepEqual(reduce(nav, { name: "char", char: "u" }, env).effects, [], `u is text in ${focus}`);
    const r = reduce(nav, { name: "ctrl-z" }, env);
    assert.deepEqual([r.effects, r.nav.focus], [undo, "items"], `⌃Z leaves ${focus}`);
  }
  assert.equal(parseKey("\x1a").name, "ctrl-z");
  assert.equal(parseKey("\x1b[122;5u").name, "ctrl-z");
  assert.deepEqual(reduceMouse(initialNav(), { button: "left", target: { t: "undo" } }, env).effects, undo);
});
test("config UI: u and the footer button undo the last change; the cursor survives structural undo", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  router.config.beginHistory();
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => router.config.undo(),
      undoDepth: () => router.config.undoDepth(),
      apply: (c) => router.config.apply(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const screen = () => ui.render(100);
  const type = (s: string) => ui.handleInput(s);
  assert.ok(!screen().some((r) => r.includes("undo (")), "no undo button before any change");
  type("\r\x1b[B\x1b[B\x1b[C"); // simple › Thinking → next level
  const thinking = defined(router.cfg.tiers[0], "tier 0").thinking;
  assert.notEqual(thinking, defined(DEFAULT_CONFIG.tiers[0], "default tier 0").thinking);
  assert.ok(screen().some((r) => r.includes("↶ undo (1)")));
  type("u");
  assert.equal(
    defined(router.cfg.tiers[0], "tier 0").thinking,
    defined(DEFAULT_CONFIG.tiers[0], "default tier 0").thinking,
  );
  assert.ok(screen().some((r) => r.includes("undid: simple: thinking")));
  type("u"); // nothing left
  assert.ok(screen().some((r) => r.includes("nothing to undo")));
  // create a tier, then undo it with the footer button: the cursor falls back to a valid section
  type("\x1b\x1b[B\x1b[B\x1b[B\r\r");
  type("extra\r");
  assert.equal(router.cfg.tiers.length, 4);
  const rows = screen();
  const row = rows.findIndex((r) => r.includes("↶ undo"));
  assert.ok(row > 0);
  ui.handleMouse({ row, col: defined(rows[row], "the undo row").indexOf("↶"), button: "left", action: "press" });
  assert.equal(router.cfg.tiers.length, 3);
  assert.match(head(screen()), /Router models/, "back on the section list: the new tier's page no longer exists");
  assert.ok(screen().every((r) => cellW(r) <= 100));
  router.config.endHistory();
});
test("config UI: a short terminal still reaches every section, keeps the help and message rows, and scrolls the editor to the caret", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const mk = (rows: number, over: Partial<ConfigUiHost> = {}) => {
    const cfg = cfgWith({});
    const host: ConfigUiHost = {
      cfg: () => cfg,
      catalog: () => CATALOG,
      facade: () => facade(),
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      apply: () => SAVED,
      undo: () => undefined,
      undoDepth: () => 0,
      ...over,
    };
    const changes: ConfigChange[] = [];
    const ui = new ConfigUi(
      { ...host, apply: (c) => (changes.push(c), host.apply(c)) },
      { fg: (_t: string, s: string) => s },
      { size: () => ({ columns: 100, rows }), requestRender: () => {}, close: () => {} },
    );
    return { ui, changes, screen: (w = 100) => ui.render(w) };
  };
  // 14 terminal rows: the panel has 10 lines; there are 8 sections plus headers
  const { ui, screen, changes } = mk(14);
  for (let i = 0; i < 7; i++) ui.handleInput("\x1b[B"); // → Learning, the last section
  const last = screen();
  assert.ok(
    last.some((r) => r.includes("❯ ✦ Learning")),
    `the selected section is on screen:\n${last.join("\n")}`,
  );
  const row = last.findIndex((r) => r.includes("Learning"));
  ui.handleInput("\x1b[A\x1b[A");
  const mid = screen();
  assert.ok(
    mid.some((r) => r.includes("❯ ⚖ Judge")),
    "scrolled back up with the cursor",
  );
  const listed = screen();
  const judgeRow = listed.findIndex((r) => r.slice(0, 26).includes("Judge"));
  assert.ok(judgeRow > 0);
  ui.handleMouse({ row: judgeRow, col: 5, button: "left", action: "press" });
  assert.match(head(screen()), /Router › Judge/, "a click lands on the section drawn on that row after scrolling");
  void row;
  void changes;
  // tier page in a short terminal: help line and a warning message stay inside the panel
  const warn = mk(14, {
    apply: () => ({ status: "saved", warnings: [{ path: "tiers[2]", message: "something to say", fatal: false }] }),
  });
  warn.ui.handleInput("\r\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[C");
  const tierPage = warn.screen();
  assert.ok(
    tierPage.some((r) => r.includes("tiers[2]: something to say")),
    `warning visible:\n${tierPage.join("\n")}`,
  );
  assert.ok(
    tierPage.some((r) => /Ceiling on input\+output|Smallest context|Only consider|Thinking level/.test(r)),
    "help line visible",
  );
  for (const r of tierPage) assert.ok(cellW(r) <= 100);
  // the criteria editor: 600 characters of CJK, caret at the end, then Home
  const long = "日本語の基準".repeat(100);
  const ed = mk(30, {
    cfg: () =>
      cfgWith({
        tiers: [
          { name: "a", model: "auto", criteria: long },
          { name: "b", model: "auto" },
        ],
      }),
  });
  ed.ui.handleInput("\r\x1b[B\r"); // tier a › Criteria → editor
  const atEnd = ed.screen(80);
  assert.ok(
    atEnd.some((r) => r.includes("▏")),
    "the caret is on screen at the end of a long text",
  );
  assert.ok(
    atEnd.some((r) => /line \d+\/\d+/.test(r)),
    "and the footer says where in the text it is",
  );
  ed.screen(80).forEach((r) => assert.ok(cellW(r) <= 80, `editor row too wide: ${cellW(r)}`));
  ed.ui.handleInput("\x1b[H"); // Home
  const atStart = ed.screen(80);
  assert.ok(
    atStart.some((r) => /▏日本語の基準/.test(r)),
    "Home scrolls back to the start",
  );
  assert.ok(atStart.some((r) => /line 1\//.test(r)));
});
test("editor text edits by glyph: the caret never splits an emoji sequence or an accented letter", () => {
  const env = stubEnv(4, [4], () => 1);
  const key = (nav: Nav, name: string, char?: string) => reduce(nav, { name, char }, env).nav;
  let nav: Nav = { ...initialNav(), focus: "editor", editor: { text: "a👨‍👩‍👧é", cursor: 3, purpose: "criteria" } };
  nav = key(nav, "left");
  assert.equal(nav.editor.cursor, 2, "one press moves over the whole family emoji");
  nav = key(nav, "backspace");
  assert.deepEqual([nav.editor.text, nav.editor.cursor], ["aé", 1], "backspace deletes the whole glyph");
  nav = key(nav, "char", "\u0301"); // a combining acute typed after the 'a'
  assert.deepEqual(
    [nav.editor.text, nav.editor.cursor],
    ["a\u0301é", 1],
    "joins the previous glyph; the caret stays after it",
  );
  nav = key(nav, "delete");
  assert.equal(nav.editor.text, "a\u0301", "delete removes the whole next glyph");
});
test("editor: a failed judge listing is asked for once, shown, and retried only on Enter", async () => {
  let calls = 0;
  let fail = true;
  // The host repaints whenever asked, as omp does; with a load triggered from render that is an endless loop.
  const { ui, screen } = editorWith(
    {
      judges: () => {
        calls++;
        return fail
          ? Promise.reject(new Error("gateway down"))
          : Promise.resolve([{ id: "typesafe/jev-1", api: "typesafe" }]);
      },
    },
    (view) => view.render(100),
  );
  ui.handleInput("\x1b[B".repeat(5)); // rest the cursor on Judge: the right pane shows it
  await flush();
  assert.equal(calls, 1, "asked when the cursor reached the section, before anything was drawn");
  assert.match(screen(), /Judge/);
  await flush();
  for (let i = 0; i < 50; i++) screen();
  await flush();
  assert.equal(calls, 1, "repaints must not ask again");
  assert.match(screen(), /unavailable\s+gateway down/);
  ui.handleInput("\r\x1b[B"); // into the section, onto the "unavailable" row
  assert.match(screen(), /❯ unavailable/);
  ui.handleInput("\r");
  await flush();
  assert.equal(calls, 2, "Enter on the row asks again");
  assert.match(screen(), /unavailable\s+gateway down/);
  fail = false;
  ui.handleInput("\r");
  await flush();
  assert.equal(calls, 3);
  assert.match(screen(), /typesafe\/jev-1/);
  assert.doesNotMatch(screen(), /unavailable/);
  for (let i = 0; i < 20; i++) screen();
  await flush();
  assert.equal(calls, 3, "a loaded list is not fetched again");
  // a host that throws instead of rejecting is handled the same way
  let syncCalls = 0;
  const sync = editorWith({
    judges: () => {
      syncCalls++;
      throw new Error("no gateway");
    },
  });
  sync.ui.handleInput("\x1b[B".repeat(5));
  sync.screen();
  await flush();
  assert.match(sync.screen(), /unavailable\s+no gateway/);
  assert.equal(syncCalls, 1);
});
test("editor: a change or undo that cannot be saved is reported in the panel, not thrown at the host", () => {
  let broken = true;
  const applied: ConfigChange[] = [];
  const { ui, state, screen } = editorWith({
    apply: (c) => {
      if (broken) throw new SyntaxError("JSON Parse error: Property name must be a string literal");
      applied.push(c);
      return SAVED;
    },
    undo: () => {
      throw new Error("EROFS: read-only file system");
    },
    undoDepth: () => applied.length + 1,
  });
  ui.handleInput("\x1b[B\x1b[B\r"); // complex tier
  ui.handleInput("\x1b[B\x1b[B"); // Thinking
  assert.doesNotThrow(() => ui.handleInput("\x1b[C"));
  assert.match(screen(), /not saved: JSON Parse error/);
  assert.doesNotMatch(screen(), /1 saved/, "a failed change is not counted as saved");
  assert.doesNotThrow(() => ui.handleInput("u"));
  assert.match(screen(), /not undone: EROFS/);
  assert.doesNotThrow(() => ui.handleMouse({ row: 0, col: 3, button: "left", action: "press" }));
  // the editor still works once the file is fixed, and still closes
  broken = false;
  ui.handleInput("\r\x1b[C"); // back into the tier; the cursor is still on Thinking
  assert.deepEqual(applied, [{ kind: "tier", index: 2, patch: { thinking: "xhigh" } }]);
  assert.match(screen(), /1 saved/);
  ui.handleInput("\x1b\x1b");
  assert.equal(state.closed, true);
});
test("editor: guardView reports the first exception from any entry point once and goes inert", () => {
  const errors: unknown[] = [];
  let explode = false;
  const calls: string[] = [];
  const inner: GuardedView = {
    render: (w) => {
      if (explode) throw new Error("render blew up");
      return [`w=${w}`];
    },
    handleInput: (d) => void calls.push(`key:${d}`),
    paste: (text) => void calls.push(`paste:${text}`),
    handleMouse: () => {
      throw new Error("mouse blew up");
    },
  };
  const view = guardView(inner, (err) => errors.push(err));
  assert.deepEqual(view.render(7), ["w=7"]);
  view.handleInput("a");
  view.paste("b");
  assert.deepEqual(calls, ["key:a", "paste:b"]);
  explode = true;
  assert.deepEqual(view.render(7), [], "a throwing paint draws nothing");
  assert.equal(errorMessage(errors[0]), "render blew up");
  view.handleInput("c");
  view.handleMouse({ row: 0, col: 0, button: "left", action: "press" });
  explode = false;
  assert.deepEqual(view.render(7), []);
  assert.deepEqual(calls, ["key:a", "paste:b"], "nothing reaches a view that failed");
  assert.equal(errors.length, 1, "reported once");
  const mouse = guardView(inner, (err) => errors.push(err));
  assert.doesNotThrow(() => mouse.handleMouse({ row: 0, col: 0, button: "left", action: "press" }));
  assert.equal(errorMessage(errors[1]), "mouse blew up");
});
test("editor: configure() always ends the undo history, falls back when the node view fails, and closes on an editor error", async () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "complex");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  type Plain = { render(w: number): string[]; handleInput(d: string): void };
  const tui = { size: () => ({ columns: 100, rows: 40 }), requestRender() {} };
  const theme = { fg: (_t: string, s: string) => s };
  const withCustom = (
    custom: (factory: (...a: unknown[]) => unknown) => Promise<unknown>,
    models = m.ctx.models,
  ): FakeContext => ({
    ...m.ctx,
    mode: "tui",
    models,
    // The dialogs below call the factory with stand-ins for omp's terminal objects: only this test knows their shape.
    ui: { ...m.ctx.ui, custom: custom as FakeContext["ui"]["custom"] },
  });
  /** A host that mounts the view and runs `drive` against it; resolves when the view calls done. */
  const mount = (drive: (view: Plain) => void) => (factory: (...a: unknown[]) => unknown) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    drive(factory(tui, theme, {}, resolve) as Plain);
    return promise;
  };
  const noNode = () => Promise.resolve(undefined);

  // 1. the host rejects the dialog: the error surfaces, and later changes are not recorded as undoable
  await assert.rejects(
    commands(router).configure(
      withCustom(async () => Promise.reject(new Error("dialog aborted"))),
      noNode,
    ),
    /dialog aborted/,
  );
  router.config.apply({ kind: "set", path: "routing.minConfidence", value: 0.7 });
  assert.equal(router.config.undoDepth(), 0, "history ended although the dialog failed");

  // 2. the node view throws while mounting: the plain keys-only view is used instead
  let frames = 0;
  const saved = await commands(router).configure(
    withCustom(
      mount((view) => {
        frames = view.render(100).length;
        view.handleInput("\x1b[B\x1b[B\r\x1b[B\x1b[B\x1b[C"); // complex › Thinking → next
        view.handleInput("\x1b\x1b");
      }),
    ),
    () =>
      Promise.resolve({
        configNode: () => {
          throw new Error("jsx runtime mismatch");
        },
      }),
  );
  assert.ok(frames > 10, "the fallback view rendered");
  assert.ok(
    m.host.logs.some((l) => /^warn autorouter: the editor's node view did not mount \(jsx runtime mismatch\)/.test(l)),
    "the reason the node view was not used is logged",
  );
  assert.equal(saved, 1);
  assert.equal(defined(router.cfg.tiers[2], "tier 2").thinking, "xhigh");
  assert.equal(router.config.undoDepth(), 0);

  // 3. the editor itself throws (model catalog unavailable mid-session): it closes, says why, and cleans up
  let afterError: string[] = ["not rendered"];
  const brokenModels = {
    ...m.ctx.models,
    list: () => {
      throw new Error("catalog unavailable");
    },
  } as typeof m.ctx.models;
  await assert.rejects(
    commands(router).configure(
      withCustom(
        mount((view) => {
          assert.doesNotThrow(() => view.render(100));
          assert.doesNotThrow(() => view.handleInput("\r"));
          afterError = view.render(100);
        }),
        brokenModels,
      ),
      noNode,
    ),
    /the editor closed after an error: catalog unavailable/,
  );
  assert.deepEqual(afterError, [], "the failed view draws nothing and takes no more input");
  router.config.apply({ kind: "unset", path: "routing.minConfidence" });
  assert.equal(router.config.undoDepth(), 0);
});
test("editor input: bracketed paste is one insert, line breaks become spaces, text is capped, Alt chords are ignored", () => {
  const env = stubEnv(4, [4], () => 3);
  const crit: Nav = { ...initialNav(), focus: "editor", editor: { text: "ab", cursor: 1, purpose: "criteria" } };
  assert.deepEqual(tokenize("x\x1b[200~line1\nline2\x1b[201~y"), ["x", "\x1b[200~line1\nline2\x1b[201~", "y"]);
  assert.deepEqual(tokenize("\x1b[200~unterminated\r\ntext"), ["\x1b[200~unterminated\r\ntext"]);
  assert.deepEqual(parseKey("\x1b[200~a\x1b[201~"), { name: "paste", text: "a" });
  // pasted into the editor: not executed as keys
  let nav = crit;
  for (const tok of tokenize("\x1b[200~X\nuq \x1b[31mY\x1b[201~")) nav = reduce(nav, parseKey(tok), env).nav;
  assert.deepEqual(
    [nav.focus, nav.editor.text, nav.editor.cursor],
    ["editor", "aX uq [31mYb", 11],
    "newline became a space; letters were text, not commands; control characters dropped",
  );
  // on the section list a paste does nothing at all (no `q` to close, no `u` to undo)
  const list = reduce({ ...initialNav() }, { name: "paste", text: "quq" }, env);
  assert.deepEqual([list.effects, list.nav.focus], [[], "sections"]);
  // length limits: criteria 2000, names 24, search 200
  const big = reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "criteria" } },
    { name: "paste", text: "日".repeat(5000) },
    env,
  ).nav;
  assert.equal(graphemes(big.editor.text).length, 2000);
  const full = reduce(big, { name: "char", char: "x" }, env).nav;
  assert.equal(full.editor.text, big.editor.text, "typing past the limit is ignored");
  const name = reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "rename" } },
    { name: "paste", text: "a".repeat(100) },
    env,
  ).nav;
  assert.equal(name.editor.text.length, 24);
  const search = reduce({ ...initialNav(), focus: "picker" }, { name: "paste", text: "q".repeat(500) }, env).nav;
  assert.equal(search.picker.query.length, 200);
  // a 200 KB paste is one edit, not 200,000 reductions
  const started = performance.now();
  reduce(
    { ...crit, editor: { text: "", cursor: 0, purpose: "criteria" } },
    { name: "paste", text: "z".repeat(200_000) },
    env,
  );
  assert.ok(performance.now() - started < 100, `paste took ${Math.round(performance.now() - started)}ms`);
  // Alt/Super chords are not text and not commands; a lone Esc still is Esc
  for (const seq of ["\x1b[113;3u", "\x1b[117;9u", "\x1b[98;3u", "\x1bb", "\x1bq", "\x1bu"])
    assert.equal(parseKey(seq).name, "other", JSON.stringify(seq));
  assert.deepEqual(tokenize("\x1bb\x1b"), ["\x1bb", "\x1b"]);
  assert.equal(parseKey("\x1b").name, "esc");
  assert.equal(parseKey("\x1b[113;5u").name, "other", "Ctrl+q is not a command here");
  assert.equal(parseKey("\x1b[113;2u").char, "Q", "Shift is still a capital letter");
  const alt = reduce(
    { ...initialNav(), focus: "editor", editor: { text: "keep", cursor: 4, purpose: "criteria" } },
    parseKey("\x1bb"),
    env,
  );
  assert.deepEqual([alt.nav.focus, alt.nav.editor.text], ["editor", "keep"], "Alt+b does not cancel the editor");
});
test("editor undo: ⌃Z keeps typed text when there is nothing to undo, and leaves the field when there is", () => {
  const nothing = stubEnv(4, [4], () => 3, false);
  const some = stubEnv(4, [4], () => 3, true);
  const editing: Nav = {
    ...initialNav(),
    focus: "editor",
    editor: { text: "half written criteria", cursor: 4, purpose: "criteria" },
  };
  const typing: Nav = { ...initialNav(), focus: "picker", picker: { query: "claude", cursor: 0 } };
  for (const nav of [editing, typing, { ...initialNav(), focus: "confirm" as const }]) {
    const kept = reduce(nav, { name: "ctrl-z" }, nothing);
    assert.deepEqual([kept.effects, kept.nav], [[], nav], `nothing to undo in ${nav.focus}: state untouched`);
    const clicked = reduceMouse(nav, { button: "left", target: { t: "undo" } }, nothing);
    assert.deepEqual([clicked.effects, clicked.nav], [[], nav]);
    for (const r of [
      reduce(nav, { name: "ctrl-z" }, some),
      reduceMouse(nav, { button: "left", target: { t: "undo" } }, some),
    ])
      assert.deepEqual(
        [r.effects, r.nav.focus],
        [[{ type: "undo" }], "items"],
        `${nav.focus} is left when something is undone`,
      );
  }
  // on the lists, an empty history still reports "nothing to undo" through the effect
  assert.deepEqual(reduce(initialNav(), { name: "ctrl-z" }, nothing).effects, [{ type: "undo" }]);
});
test("editor: undo by footer click while the criteria editor is open cannot save text onto another tier; refused edits are not counted", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const m = mockHost(() => "simple");
  const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
  router.config.beginHistory();
  const ui = new ConfigUi(
    {
      cfg: () => router.cfg,
      catalog: () => m.ctx.models.list(),
      facade: () => m.ctx.models,
      currentKey: () => "",
      judges: () => Promise.resolve([]),
      judgeStatus: () => ({}),
      undo: () => router.config.undo(),
      undoDepth: () => router.config.undoDepth(),
      apply: (c) => router.config.apply(c),
    },
    { fg: (_t: string, s: string) => s },
    { size: () => ({ columns: 100, rows: 40 }), requestRender: () => {}, close: () => {} },
  );
  const screen = () => ui.render(100);
  const rankUp = () => {
    /* Rank row of the simple tier */ ui.handleInput("\r" + "\x1b[B".repeat(8) + "\x1b[C");
  };
  // simple is the lowest tier: moving it up swaps it with standard
  rankUp();
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["standard", "simple", "complex"],
  );
  assert.ok(screen().some((r) => r.includes("1 saved")));
  // ← on the same row now moves it back down (a real change), then ← again at the bottom is a no-op: not counted
  ui.handleInput("\x1b[D");
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
  );
  ui.handleInput("\x1b[D\x1b[D\x1b[D");
  assert.equal(router.config.undoDepth(), 2, "two real changes in the history");
  assert.ok(
    screen().some((r) => r.includes("2 saved")),
    `refused edits are not counted:\n${screen().join("\n")}`,
  );
  // move simple up, open its Criteria editor (the tier now sits at index 1), then click undo in the footer
  ui.handleInput("\x1b[C"); // simple up again: [standard, simple, complex], cursor follows to index 1
  ui.handleInput("\x1b[A".repeat(7)); // Rank (item 8) → Criteria (item 1)
  ui.handleInput("\r");
  assert.match(head(screen()), /simple › Criteria/);
  ui.handleInput("XYZ");
  const rows = screen();
  const footer = rows.findIndex((r) => r.includes("↶ undo"));
  ui.handleMouse({
    row: footer,
    col: defined(rows[footer], "the undo row").indexOf("↶"),
    button: "left",
    action: "press",
  });
  assert.deepEqual(
    router.cfg.tiers.map((x) => x.name),
    ["simple", "standard", "complex"],
    "the move was undone",
  );
  assert.doesNotMatch(
    head(screen()),
    /Criteria/,
    "the editor was left, so Enter cannot save its text onto whichever tier is at that index now",
  );
  ui.handleInput("\r");
  assert.ok(
    router.cfg.tiers.every((x) => !x.criteria.includes("XYZ")),
    "no tier received the half-typed text",
  );
  router.config.endHistory();
});
// The two storms below run thousands of random edits, the first through the real config file and state
// store. That takes 4 to 6 s on a GitHub runner, over the 5 s a test gets by default: hence their 30 s.
test("config UI against the real router: random key and mouse storms keep the config valid, the widths right, and Esc working", () => {
  const file = box.configFile;
  const keys = [
    ...ALL_KEYS,
    "\r",
    "\r",
    "\r",
    "\x1b[C",
    "\x1b[C",
    "\x1b[D",
    "\x7f",
    "u",
    "y",
    "\x1b[B",
    "\x1b[B",
    "\x1b[A",
    "a",
    "b",
    "e",
    "w",
  ];
  for (let seed = 1; seed <= 40; seed++) {
    fs.writeFileSync(file, JSON.stringify({}));
    const m = mockHost(() => "simple");
    const router = new Autorouter(m.pi, { ...box.deps, gateway: m.gateway });
    router.config.beginHistory();
    const rnd = lcg(seed * 104729);
    let closed = false;
    const rows = defined([14, 20, 30, 40][seed % 4], "a height");
    const ui = new ConfigUi(
      {
        cfg: () => router.cfg,
        catalog: () => m.ctx.models.list(),
        facade: () => m.ctx.models,
        currentKey: () => key(m.host.current) ?? "",
        judges: async () => (seed % 5 === 0 ? Promise.reject(new Error("down")) : [{ id: "typesafe/jev-1" }]),
        judgeStatus: () => ({}),
        undo: () => router.config.undo(),
        undoDepth: () => router.config.undoDepth(),
        apply: (c) => router.config.apply(c),
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const width = defined([24, 50, 64, 100][seed % 4], "a width");
    const trace: string[] = [];
    for (let i = 0; i < 120 && !closed; i++) {
      if (rnd() < 0.3) {
        const ev = {
          row: Math.floor(rnd() * (rows - 2)),
          col: Math.floor(rnd() * width),
          button: pick(["left", "left", "right", "wheel-up", "wheel-down"], rnd),
          action: "press",
        };
        trace.push(JSON.stringify(ev));
        ui.handleMouse(ev);
      } else {
        const k = pick(keys, rnd);
        trace.push(JSON.stringify(k));
        ui.handleInput(k);
      }
      for (const line of ui.render(width))
        assert.ok(cellW(line) <= width, `row too wide at ${width} (seed ${seed}): ${line}`);
      // whatever happened, what is on disk is a valid config the router can use
      readUserConfig(file); // throws unless the file is JSON
      const loaded = loadConfig(file, {});
      assert.ok(
        loaded.config.tiers.length >= 2,
        `fewer than two tiers on disk (seed ${seed}): ${trace.slice(-6).join(" ")}`,
      );
      assert.ok(
        loaded.config.tiers.some((t) => t.name === loaded.config.routing.defaultTier),
        `defaultTier names no tier (seed ${seed})`,
      );
      assert.ok(!loaded.warnings.some((w) => w.fatal), `${loaded.warnings.map(warningText).join("|")} (seed ${seed})`);
      assert.deepEqual(
        router.cfg.tiers.map((t) => t.name),
        loaded.config.tiers.map((t) => t.name),
        "the router follows the file",
      );
    }
    for (let i = 0; i < 3 && !closed; i++) ui.handleInput("\x1b");
    assert.ok(closed, `Esc did not close the editor (seed ${seed}): ${trace.slice(-8).join(" ")}`);
    router.config.endHistory();
  }
}, 30_000);
test("config UI: random key storms never throw, never overflow the width, and Esc always closes", () => {
  fs.writeFileSync(box.configFile, JSON.stringify({}));
  const cfg = validateConfig({}).config;
  const facade = { list: () => CATALOG, resolve: (s: string) => CATALOG.find((m) => `${m.provider}/${m.id}` === s) };
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = lcg(seed * 7919);
    let closed = false;
    const ui = new ConfigUi(
      {
        cfg: () => cfg,
        catalog: () => CATALOG,
        facade: () => facade,
        currentKey: () => "local/qwen",
        judges: () => Promise.resolve([{ id: "typesafe/jev-1" }]),
        judgeStatus: () => ({}),
        undo: () => undefined,
        undoDepth: () => 0,
        apply: (): ChangeResult => SAVED,
      },
      { fg: (_t: string, s: string) => s },
      {
        size: () => ({ columns: 100, rows: 30 }),
        requestRender: () => {},
        close: () => {
          closed = true;
        },
      },
    );
    const width = defined([24, 50, 64, 100][seed % 4], "a width");
    for (let i = 0; i < 80 && !closed; i++) {
      if (rnd() < 0.3)
        ui.handleMouse({
          row: Math.floor(rnd() * 28),
          col: Math.floor(rnd() * 100),
          button: pick(["left", "right", "wheel-up", "wheel-down", "middle"], rnd),
          action: rnd() < 0.8 ? "press" : "release",
        });
      else ui.handleInput(pick(ALL_KEYS, rnd) + (rnd() < 0.2 ? "x" : ""));
      for (const line of ui.render(width)) assert.ok(cellW(line) <= width, `row too wide at ${width} (seed ${seed})`);
    }
    for (let i = 0; i < 3 && !closed; i++) ui.handleInput("\x1b");
    assert.ok(closed, `editor did not close (seed ${seed})`);
  }
}, 30_000);
