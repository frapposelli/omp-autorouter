// Navigation state machine of the `/router models` editor. Pure: a state, a key and a description of
// what is on screen go in; the next state and the effects to run come out. No I/O, no rendering.
//
// Screens form a stack of depth ≤ 3, and every screen has the same exit:
//
//   sections ──⏎/→──▶ items ──⏎ on "Model"──▶ picker
//      │ ⎋ closes        │ ⎋ pops               │ ⎋ pops
//
// so three ⎋ presses close the editor from anywhere, whatever else happened before. ←, when it has
// nothing to adjust, also pops; Ctrl+C closes at once.

import type { UiChange } from "./configui.ts";

export interface Key {
  name: string;
  char?: string;
}

const NAMED: Record<string, string> = {
  "\r": "enter", "\n": "enter", "\x1b": "esc", "\t": "tab", "\x1b[Z": "backtab", "\x7f": "backspace", "\b": "backspace",
  "\x03": "ctrl-c", "\x15": "ctrl-u", "\x1b[3~": "delete", "\x1b[5~": "pageup", "\x1b[6~": "pagedown", "\x1b[1~": "home", "\x1b[7~": "home", "\x1b[4~": "end", "\x1b[8~": "end",
};
const ARROWS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };

/** Split one terminal read into key tokens (fast typing and pastes arrive several keys at a time). */
export function tokenize(data: string): string[] {
  return data.match(/\x1b\[[0-9;?]*[~A-Za-z]|\x1bO[A-Za-z]|\x1b|[\s\S]/gu) ?? [];
}

/** One token → a key. Modified arrows (`ESC[1;5A`) count as the plain arrow; unknown sequences are `other`. */
export function parseKey(tok: string): Key {
  const named = NAMED[tok];
  if (named) return { name: named };
  const csi = /^\x1b(?:\[(?:[0-9]+;)*[0-9]*|O)([A-Z])$/.exec(tok);
  if (csi && ARROWS[csi[1]]) return { name: ARROWS[csi[1]] };
  if ([...tok].length === 1 && tok >= " " && tok !== "\x7f") return { name: "char", char: tok };
  return { name: "other" };
}

export type Act = { type: "change"; change: UiChange } | { type: "openPicker" } | { type: "openEditor"; text: string };

export interface ItemActs {
  enter?: Act;
  adjust?: (dir: -1 | 1) => Act;
  reset?: Act;
}

export interface Nav {
  focus: "sections" | "items" | "picker" | "editor";
  section: number;
  item: number;
  picker: { query: string; cursor: number };
  /** Single-line text being edited (tier criteria); `cursor` is a character offset. */
  editor: { text: string; cursor: number };
}

export type Effect = { type: "close" } | { type: "change"; change: UiChange };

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
}

export const initialNav = (): Nav => ({ focus: "sections", section: 0, item: 0, picker: { query: "", cursor: 0 }, editor: { text: "", cursor: 0 } });

const clamp = (n: number, len: number) => Math.max(0, Math.min(len - 1, n));

export function reduce(nav: Nav, key: Key, env: Env): { nav: Nav; effects: Effect[] } {
  const next: Nav = { ...nav, picker: { ...nav.picker }, editor: { ...nav.editor } };
  const effects: Effect[] = [];
  const run = (act: Act | undefined): void => {
    if (!act) return;
    if (act.type === "change") effects.push({ type: "change", change: act.change });
    else if (act.type === "openEditor") {
      next.focus = "editor";
      next.editor = { text: act.text, cursor: [...act.text].length };
    } else {
      next.focus = "picker";
      next.picker = { query: "", cursor: 0 };
    }
  };
  if (key.name === "ctrl-c") return { nav, effects: [{ type: "close" }] };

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
    const it = items[clamp(nav.item, items.length)];
    switch (key.name) {
      case "up":
        next.item = clamp(nav.item - 1, items.length);
        break;
      case "down":
        next.item = clamp(nav.item + 1, items.length);
        break;
      case "pageup":
        next.item = clamp(nav.item - 5, items.length);
        break;
      case "pagedown":
        next.item = clamp(nav.item + 5, items.length);
        break;
      case "home":
        next.item = 0;
        break;
      case "end":
        next.item = clamp(items.length - 1, items.length);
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
    next.item = clamp(next.item, Math.max(1, items.length));
  } else if (nav.focus === "editor") {
    const chars = [...nav.editor.text];
    const e = next.editor;
    const at = nav.editor.cursor;
    switch (key.name) {
      case "char":
        e.text = [...chars.slice(0, at), key.char ?? "", ...chars.slice(at)].join("");
        e.cursor = at + 1;
        break;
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
        // An empty criteria is not a valid rubric; stay in the editor (⎋ still cancels).
        if (text && tier !== undefined) {
          effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { criteria: text } } });
          next.focus = "items";
        }
        break;
      }
      case "esc":
        next.focus = "items";
        break;
      default:
    }
  } else {
    const specs = env.pickerSpecs(nav);
    const p = next.picker;
    const spec = specs[clamp(p.cursor, specs.length)];
    const tier = env.tierIndex(nav);
    switch (key.name) {
      case "up":
        p.cursor = clamp(p.cursor - 1, specs.length);
        break;
      case "down":
        p.cursor = clamp(p.cursor + 1, specs.length);
        break;
      case "pageup":
        p.cursor = clamp(p.cursor - 10, specs.length);
        break;
      case "pagedown":
        p.cursor = clamp(p.cursor + 10, specs.length);
        break;
      case "home":
        p.cursor = 0;
        break;
      case "end":
        p.cursor = clamp(specs.length - 1, specs.length);
        break;
      case "enter":
        if (spec !== undefined && tier !== undefined) effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { model: [spec] } } });
        next.focus = "items";
        break;
      case "tab":
      case "right": {
        if (key.name === "tab" && spec !== undefined && tier !== undefined) {
          const chain = env.chain(nav);
          const model = !chain.includes(spec) ? [...chain, spec] : chain.length > 1 ? chain.filter((c) => c !== spec) : chain;
          if (model !== chain) effects.push({ type: "change", change: { kind: "tier", index: tier, patch: { model } } });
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
        p.query += key.char ?? "";
        p.cursor = 0;
        break;
      case "esc":
        next.focus = "items";
        break;
      default:
    }
  }
  if (effects.some((e) => e.type === "close")) return { nav: next, effects };
  next.section = clamp(next.section, env.sections());
  return { nav: next, effects };
}

/** Number of ⎋ presses that close the editor from this state. */
export const escapesToClose = (nav: Nav): number => (nav.focus === "picker" || nav.focus === "editor" ? 3 : nav.focus === "items" ? 2 : 1);
