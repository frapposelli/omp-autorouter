// Navigation state machine of the `/router models` editor: a state, a key and a description of
// what is on screen go in; the next state and the effects to run come out. No I/O, no rendering.
//
// Screens form a stack of depth ≤ 3, and every screen has the same exit:
//
//   sections ──⏎/→──▶ items ──⏎ on "Model"──▶ picker
//      │ ⎋ closes        │ ⎋ pops               │ ⎋ pops
//
// so three ⎋ presses close the editor from anywhere, whatever else happened before. ←, when it has
// nothing to adjust, also pops; Ctrl+C closes at once.

import type { ConfigChange } from "../domain/config.ts";
import { MAX_CRITERIA_CHARS } from "../domain/config.ts";
import { clampIndex } from "../domain/numbers.ts";
import { replaceControlChars } from "../domain/textutil.ts";
import { graphemes } from "./report.ts";

export interface Key {
  name: string;
  char?: string;
  /** For `paste`: the pasted text. */
  text?: string;
}

const NAMED: Record<string, string> = {
  "\r": "enter",
  "\n": "enter",
  "\x1b": "esc",
  "\t": "tab",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x03": "ctrl-c",
  "\x15": "ctrl-u",
  "\x1a": "ctrl-z",
};
const LETTER_KEYS: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  Z: "backtab",
};
const TILDE_KEYS: Record<number, string> = {
  1: "home",
  3: "delete",
  4: "end",
  5: "pageup",
  6: "pagedown",
  7: "home",
  8: "end",
};
const CODE_KEYS: Record<number, string> = {
  27: "esc",
  13: "enter",
  9: "tab",
  127: "backspace",
  8: "backspace",
  57414: "enter",
};

/** Split one terminal read into key tokens (fast typing and pastes arrive several keys at a time). */
export function tokenize(data: string): string[] {
  // A bracketed paste (ESC[200~ … ESC[201~) is one token; ESC followed at once by a character is Alt+character.
  return (
    data.match(
      /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)|\x1b\[[0-9;:?<=>]*[~A-Za-z]|\x1bO[A-Za-z]|\x1b[^\x1b[O]|\x1b|[\s\S]/gu,
    ) ?? []
  );
}

const CTRL = 4;
/** Alt, Super, Hyper and Meta: combinations the editor has no use for, so they must not type or command. */
const OTHER_MODS = 2 | 8 | 16 | 32;

/**
 * One token → a key. Understands plain bytes, legacy escape sequences, the kitty keyboard protocol
 * (`ESC[27u`, `ESC[13;1:1u`, key-release events) and xterm modifyOtherKeys (`ESC[27;1;27~`), which is
 * what terminals send once omp has enabled enhanced keyboard reporting. Modifiers other than Ctrl
 * are ignored; release events and unknown sequences are `other`.
 */
export function parseKey(tok: string): Key {
  const named = NAMED[tok];
  if (named) return { name: named };
  if (tok.startsWith("\x1b[200~")) return { name: "paste", text: tok.slice(6).replace(/\x1b\[201~$/, "") };
  // ESC + a character in one read: Alt+character (a lone Esc arrives on its own).
  if (/^\x1b[^\x1b[O]$/u.test(tok)) return { name: "other" };
  const m = /^\x1b(?:\[([0-9;:?<=>]*)([~A-Za-z])|O([A-Za-z]))$/.exec(tok);
  if (m) {
    const final = m[2] ?? m[3] ?? "";
    const params = (m[1] ?? "").split(";");
    const [modField, eventField] = (params[1] ?? "").split(":");
    const mods = modField ? Math.max(0, Number.parseInt(modField, 10) - 1) : 0;
    if (eventField === "3") return { name: "other" };
    const [firstField = ""] = (params[0] ?? "").split(":");
    const first = Number.parseInt(firstField, 10);
    let code: number | undefined;
    if (final === "u") code = first;
    else if (final === "~" && first === 27) code = Number.parseInt(params[2] ?? "", 10);
    else if (final === "~") return { name: TILDE_KEYS[first] ?? "other" };
    else return { name: LETTER_KEYS[final] ?? "other" };
    if (code === undefined || Number.isNaN(code)) return { name: "other" };
    if (code === 9 && mods & 1) return { name: "backtab" };
    const byCode = CODE_KEYS[code];
    if (byCode) return { name: byCode };
    if (mods & OTHER_MODS) return { name: "other" };
    if (mods & CTRL)
      return code === 99
        ? { name: "ctrl-c" }
        : code === 117
          ? { name: "ctrl-u" }
          : code === 122
            ? { name: "ctrl-z" }
            : { name: "other" };
    if (code >= 32 && code < 0x110000 && !(code >= 0xe000 && code <= 0xf8ff)) {
      const ch = String.fromCodePoint(code);
      return { name: "char", char: mods & 1 ? ch.toUpperCase() : ch };
    }
    return { name: "other" };
  }
  if ([...tok].length === 1 && tok >= " " && tok !== "\x7f") return { name: "char", char: tok };
  return { name: "other" };
}

type EditorPurpose = "criteria" | "rename" | "newTier";

export type Act =
  | { type: "change"; change: ConfigChange }
  | { type: "openPicker" }
  | { type: "openConfirm" }
  | { type: "loadJudges" }
  | { type: "openEditor"; text: string; purpose: EditorPurpose };

export interface ItemActs {
  enter?: Act;
  adjust?: (dir: -1 | 1) => Act;
  reset?: Act;
}

export interface Nav {
  focus: "sections" | "items" | "picker" | "editor" | "confirm";
  section: number;
  item: number;
  picker: { query: string; cursor: number };
  /** Single-line text being edited (tier criteria); `cursor` is a character offset. */
  editor: { text: string; cursor: number; purpose: EditorPurpose };
}

export type Effect =
  { type: "close" } | { type: "undo" } | { type: "loadJudges" } | { type: "change"; change: ConfigChange };

/** What the screen offers right now; the reducer never looks at anything else. */
export interface Env {
  sections(): number;
  /** Actions of the items of the current section. */
  items(nav: Nav): ItemActs[];
  /** Specs listed by the picker for its current query. */
  pickerSpecs(nav: Nav): string[];
  /** Candidate chain of the tier being edited (picker only). */
  chain(nav: Nav): string[];
  /** Tier index when the current section is a tier. */
  tierIndex(nav: Nav): number | undefined;
  /** Whether there is anything to undo (⌃Z in a text field must not throw the typed text away for nothing). */
  canUndo(): boolean;
  /** Why this editor text is not acceptable, or undefined. */
  checkText(purpose: EditorPurpose, text: string, tier: number | undefined): string | undefined;
}

/** Undo from any screen. A text field, picker or confirmation is left (the change may have removed what it was about). */
function undoNav(nav: Nav, env: Env): { nav: Nav; effects: Effect[] } {
  const inField = nav.focus === "editor" || nav.focus === "picker" || nav.focus === "confirm";
  // Nothing to undo: do not throw away what is being typed.
  if (inField && !env.canUndo()) return { nav, effects: [] };
  return { nav: { ...nav, focus: nav.focus === "sections" ? "sections" : "items" }, effects: [{ type: "undo" }] };
}

/** Longest text each editor accepts: criteria go to the judge with every classification; a name is a short token. */
const EDITOR_LIMITS: Record<EditorPurpose, number> = { criteria: MAX_CRITERIA_CHARS, rename: 24, newTier: 24 };
const SEARCH_LIMIT = 200;

/** Text made safe to insert into a one-line field: line breaks and tabs become spaces, other control characters go. */
function oneLine(text: string): string {
  return replaceControlChars(text.replace(/[\r\n\t]+/g, " "), "");
}

export const initialNav = (): Nav => ({
  focus: "sections",
  section: 0,
  item: 0,
  picker: { query: "", cursor: 0 },
  editor: { text: "", cursor: 0, purpose: "criteria" },
});

export function reduce(nav: Nav, key: Key, env: Env): { nav: Nav; effects: Effect[] } {
  const next: Nav = { ...nav, picker: { ...nav.picker }, editor: { ...nav.editor } };
  const effects: Effect[] = [];
  const run = (act: Act | undefined): void => {
    if (!act) return;
    if (act.type === "change") effects.push({ type: "change", change: act.change });
    else if (act.type === "loadJudges") effects.push({ type: "loadJudges" });
    else if (act.type === "openEditor") {
      next.focus = "editor";
      next.editor = { text: act.text, cursor: graphemes(act.text).length, purpose: act.purpose };
    } else if (act.type === "openConfirm") {
      next.focus = "confirm";
      next.picker = { query: "", cursor: 0 };
    } else {
      next.focus = "picker";
      next.picker = { query: "", cursor: 0 };
    }
  };
  if (key.name === "ctrl-c") return { nav, effects: [{ type: "close" }] };
  // Undo works everywhere (⌃Z), and as plain `u` where letters are not text input.
  if (
    key.name === "ctrl-z" ||
    (key.name === "char" && key.char === "u" && (nav.focus === "sections" || nav.focus === "items"))
  )
    return undoNav(nav, env);

  if (nav.focus === "sections") {
    switch (key.name) {
      case "up":
        next.section = (nav.section - 1 + env.sections()) % env.sections();
        next.item = 0;
        break;
      case "down":
        next.section = (nav.section + 1) % env.sections();
        next.item = 0;
        break;
      case "home":
        next.section = 0;
        next.item = 0;
        break;
      case "end":
        next.section = env.sections() - 1;
        next.item = 0;
        break;
      case "enter":
      case "right":
        next.focus = "items";
        break;
      case "esc":
        effects.push({ type: "close" });
        break;
      case "char":
        if (key.char === "q") effects.push({ type: "close" });
        break;
      default:
    }
  } else if (nav.focus === "items") {
    const items = env.items(nav);
    const it = items[clampIndex(nav.item, items.length)];
    switch (key.name) {
      case "up":
        next.item = clampIndex(nav.item - 1, items.length);
        break;
      case "down":
        next.item = clampIndex(nav.item + 1, items.length);
        break;
      case "pageup":
        next.item = clampIndex(nav.item - 5, items.length);
        break;
      case "pagedown":
        next.item = clampIndex(nav.item + 5, items.length);
        break;
      case "home":
        next.item = 0;
        break;
      case "end":
        next.item = clampIndex(items.length - 1, items.length);
        break;
      case "enter":
        run(it?.enter ?? it?.adjust?.(1));
        break;
      case "char":
        if (key.char === " ") run(it?.enter ?? it?.adjust?.(1));
        break;
      case "right":
        if (it?.adjust) run(it.adjust(1));
        break;
      case "left":
        if (it?.adjust) run(it.adjust(-1));
        else next.focus = "sections";
        break;
      case "backspace":
      case "delete":
        run(it?.reset);
        break;
      case "esc":
        next.focus = "sections";
        break;
      default:
    }
    next.item = clampIndex(next.item, items.length);
  } else if (nav.focus === "editor") {
    // Glyphs, not code points: the caret never lands inside an emoji sequence or between a letter and its accent.
    const chars = graphemes(nav.editor.text);
    const e = next.editor;
    const at = nav.editor.cursor;
    switch (key.name) {
      case "char":
      case "paste": {
        const typed = key.name === "paste" ? oneLine(key.text ?? "") : (key.char ?? "");
        const room = EDITOR_LIMITS[nav.editor.purpose] - chars.length;
        // Text past the limit is cut, not rejected: a long paste keeps what fits.
        const insert = graphemes(typed).slice(0, Math.max(0, room)).join("");
        if (!insert) break;
        const before = chars.slice(0, at).join("") + insert;
        e.text = before + chars.slice(at).join("");
        // A combining mark joins the glyph before it: count glyphs, do not add one.
        e.cursor = graphemes(before).length;
        break;
      }
      case "backspace":
        if (at > 0) {
          e.text = [...chars.slice(0, at - 1), ...chars.slice(at)].join("");
          e.cursor = at - 1;
        }
        break;
      case "delete":
        e.text = [...chars.slice(0, at), ...chars.slice(at + 1)].join("");
        break;
      case "left":
        e.cursor = Math.max(0, at - 1);
        break;
      case "right":
        e.cursor = Math.min(chars.length, at + 1);
        break;
      case "home":
        e.cursor = 0;
        break;
      case "end":
        e.cursor = chars.length;
        break;
      case "ctrl-u":
        e.text = "";
        e.cursor = 0;
        break;
      case "enter": {
        const tier = env.tierIndex(nav);
        const text = nav.editor.text.trim();
        const purpose = nav.editor.purpose;
        // An invalid text (empty criteria, taken tier name) keeps the editor open; ⎋ still cancels.
        if (!text || env.checkText(purpose, text, tier)) break;
        if (purpose === "criteria" && tier !== undefined)
          effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { criteria: text } } });
        else if (purpose === "rename" && tier !== undefined)
          effects.push({ type: "change", change: { kind: "renameTier", index: tier, name: text } });
        else if (purpose === "newTier") effects.push({ type: "change", change: { kind: "addTier", name: text } });
        else break;
        next.focus = "items";
        break;
      }
      case "esc":
        next.focus = "items";
        break;
      default:
    }
  } else if (nav.focus === "confirm") {
    // Two choices, Cancel (0, the default) and Delete (1): the picker cursor holds the selection.
    const choose = (c: number) => {
      const tier = env.tierIndex(nav);
      if (c === 1 && tier !== undefined) effects.push({ type: "change", change: { kind: "deleteTier", index: tier } });
      next.focus = c === 1 ? "sections" : "items";
    };
    switch (key.name) {
      case "up":
      case "left":
        next.picker.cursor = 0;
        break;
      case "down":
      case "right":
        next.picker.cursor = 1;
        break;
      case "enter":
        choose(nav.picker.cursor);
        break;
      case "char":
        if (key.char === "y") choose(1);
        else if (key.char === "n") choose(0);
        break;
      case "esc":
        next.focus = "items";
        break;
      default:
    }
  } else {
    const specs = env.pickerSpecs(nav);
    const p = next.picker;
    const spec = specs[clampIndex(p.cursor, specs.length)];
    const tier = env.tierIndex(nav);
    switch (key.name) {
      case "up":
        p.cursor = clampIndex(p.cursor - 1, specs.length);
        break;
      case "down":
        p.cursor = clampIndex(p.cursor + 1, specs.length);
        break;
      case "pageup":
        p.cursor = clampIndex(p.cursor - 10, specs.length);
        break;
      case "pagedown":
        p.cursor = clampIndex(p.cursor + 10, specs.length);
        break;
      case "home":
        p.cursor = 0;
        break;
      case "end":
        p.cursor = clampIndex(specs.length - 1, specs.length);
        break;
      case "enter":
        if (spec !== undefined && tier !== undefined)
          effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { model: [spec] } } });
        next.focus = "items";
        break;
      case "tab":
      case "right": {
        if (key.name === "tab" && spec !== undefined && tier !== undefined) {
          const chain = env.chain(nav);
          const model = !chain.includes(spec)
            ? [...chain, spec]
            : chain.length > 1
              ? chain.filter((c) => c !== spec)
              : chain;
          if (model !== chain)
            effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { model } } });
        }
        break;
      }
      case "backspace":
        if (p.query) {
          p.query = p.query.slice(0, -1);
          p.cursor = 0;
        } else next.focus = "items";
        break;
      case "left":
        if (!p.query) next.focus = "items";
        break;
      case "char":
      case "paste":
        p.query = graphemes(p.query + (key.name === "paste" ? oneLine(key.text ?? "") : (key.char ?? "")))
          .slice(0, SEARCH_LIMIT)
          .join("");
        p.cursor = 0;
        break;
      case "esc":
        next.focus = "items";
        break;
      default:
    }
  }
  if (effects.some((e) => e.type === "close")) return { nav: next, effects };
  next.section = clampIndex(next.section, env.sections());
  return { nav: next, effects };
}

/** Number of ⎋ presses that close the editor from this state. */
export const escapesToClose = (nav: Nav): number =>
  nav.focus === "picker" || nav.focus === "editor" || nav.focus === "confirm" ? 3 : nav.focus === "items" ? 2 : 1;

/** What a mouse report landed on, as laid out by the last render. */
export type Target = { t: "section" | "item" | "entry"; index: number } | { t: "back" } | { t: "undo" };

/**
 * A mouse press. Left click: open a section, change an item (toggle, cycle, open its picker/editor, or
 * step it up), pin a picker entry; the title bar goes back one level. Right click steps an adjustable
 * item down. The wheel moves the cursor like ↑/↓. Clicking a section always leaves a picker or editor
 * (cancelling it), so a click never traps you either.
 */
export function reduceMouse(
  nav: Nav,
  ev: { button: string; target?: Target },
  env: Env,
): { nav: Nav; effects: Effect[] } {
  const none = { nav, effects: [] as Effect[] };
  if (ev.button === "wheel-up" || ev.button === "wheel-down") {
    return nav.focus === "editor" ? none : reduce(nav, { name: ev.button === "wheel-up" ? "up" : "down" }, env);
  }
  const target = ev.target;
  if (!target || (ev.button !== "left" && ev.button !== "right")) return none;
  if (target.t === "undo") return ev.button === "left" ? undoNav(nav, env) : none;
  if (target.t === "back") return nav.focus === "sections" ? none : reduce(nav, { name: "esc" }, env);
  if (target.t === "section") {
    if (ev.button !== "left" || target.index < 0 || target.index >= env.sections()) return none;
    return {
      nav: {
        ...nav,
        focus: "items",
        section: target.index,
        item: 0,
        picker: { query: "", cursor: 0 },
        editor: { text: "", cursor: 0, purpose: "criteria" },
      },
      effects: [],
    };
  }
  if (target.t === "entry" && nav.focus === "confirm") {
    if (ev.button !== "left" || target.index < 0 || target.index > 1) return none;
    return reduce({ ...nav, picker: { query: "", cursor: target.index } }, { name: "enter" }, env);
  }
  if (target.t === "entry") {
    if (nav.focus !== "picker" || ev.button !== "left") return none;
    const specs = env.pickerSpecs(nav);
    if (target.index < 0 || target.index >= specs.length) return none;
    return reduce({ ...nav, picker: { ...nav.picker, cursor: target.index } }, { name: "enter" }, env);
  }
  if (nav.focus === "picker" || nav.focus === "editor" || nav.focus === "confirm") return none;
  const items = env.items(nav);
  const it = items[target.index];
  if (!it) return none;
  const at: Nav = { ...nav, focus: "items", item: target.index };
  if (ev.button === "right") return it.adjust ? reduce(at, { name: "left" }, env) : { nav: at, effects: [] };
  return reduce(at, { name: "enter" }, env);
}
