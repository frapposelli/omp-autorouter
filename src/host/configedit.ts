// Editing the user's config file: one change at a time, checked before it is written, and undoable
// while the `/router models` editor is open. A tier that is renamed or deleted takes what names it
// along: the default tier, the subagent mappings and its learned statistics.

import type { AutorouterConfig, ChangeResult, ConfigChange, TierConfig } from "../domain/config.ts";
import {
  DEFAULT_CONFIG,
  defaultSelect,
  deepMerge,
  setPath,
  tierNameError,
  unsetPath,
  validateConfig,
  warningText,
} from "../domain/config.ts";
import type { LearningState, TierStats } from "../domain/learning.ts";
import { readUserConfig, writeUserConfig } from "../infra/configfile.ts";

/** What the editor works on; the router provides it. */
export interface ConfigEditorDeps {
  /** The user's config file. */
  configFile: string;
  /** The config in effect: edits to the tiers start from it. */
  cfg(): AutorouterConfig;
  /** Load the file again after it was written. */
  reload(): void;
  /** Change the learned state where it is stored (under its lock). */
  mutateLearning(fn: (s: LearningState) => void): void;
}

/** One undoable editor change: the config file before it, and the learned stats it moved or dropped. */
interface HistoryEntry {
  label: string;
  user: Record<string, unknown>;
  /** The file as this change left it (serialized): undo refuses when the file no longer matches. */
  wrote?: string;
  learn?: { kind: "rename"; from: string; to: string } | { kind: "delete"; name: string; stats: TierStats };
}

/** What a tier-list edit works on: a copy of the file's effective tiers, the file's own content, and where to note what undo needs. */
interface StructureEdit {
  tiers: TierConfig[];
  user: Record<string, unknown>;
  effective: AutorouterConfig;
  undo?: HistoryEntry;
}

/** Whether two configs have the same tiers, by name and order. */
function sameTierNames(a: AutorouterConfig, b: AutorouterConfig): boolean {
  return a.tiers.length === b.tiers.length && a.tiers.every((t, i) => t.name === b.tiers[i].name);
}

/** Carry a tier's learned stats to another name (a rename, or its undo). */
function moveStats(s: LearningState, from: string, to: string): void {
  const stats = s.tiers.get(from);
  if (from === to || !stats) return;
  s.tiers.set(to, stats);
  s.tiers.delete(from);
}

/** Short human label of a config edit, for \"undid: …\" messages. */
function describeChange(c: ConfigChange, tierNames: readonly string[]): string {
  switch (c.kind) {
    case "set":
      return `${c.path} = ${JSON.stringify(c.value)}`;
    case "unset":
      return `reset ${c.path}`;
    case "tier":
      return `${tierNames[c.index] ?? "tier"}: ${Object.entries(c.patch)
        .flatMap(([k, v]) => (k === "select" && v && typeof v === "object" ? Object.keys(v) : [k]))
        .join(", ")}`;
    case "addTier":
      return `new tier ${c.name}`;
    case "renameTier":
      return `rename ${tierNames[c.index] ?? "tier"} → ${c.name}`;
    case "deleteTier":
      return `delete tier ${tierNames[c.index] ?? ""}`;
    case "moveTier":
      return `move ${tierNames[c.index] ?? "tier"} ${c.dir > 0 ? "up" : "down"}`;
  }
}

export class ConfigEditor {
  constructor(private readonly deps: ConfigEditorDeps) {}

  /** Persist one edit to the user config file and reload. A saved change carries the warnings about the edited section. */
  apply(change: ConfigChange): ChangeResult {
    const file = this.deps.configFile;
    const user = readUserConfig(file);
    // What the file says now, which is what edits must build on: `cfg()` can be older (a hand edit, another
    // session, or a config that failed to load and fell back to the defaults).
    const effective = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user)).config;
    if (change.kind !== "set" && change.kind !== "unset" && !sameTierNames(effective, this.deps.cfg())) {
      this.deps.reload();
      return {
        status: "refused",
        why: "not saved: the config file changed since the editor loaded it; reloaded, repeat the edit",
      };
    }
    const snapshot: HistoryEntry | undefined = this.history && {
      label: describeChange(
        change,
        this.deps.cfg().tiers.map((t) => t.name),
      ),
      user: structuredClone(user),
    };
    let scope: string;
    const baseline = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user)).warnings;
    // `tiers.0.thinking` with no tiers in the file edits the effective tiers, not a list made of that one field.
    if (
      (change.kind === "set" || change.kind === "unset") &&
      /^tiers(\.|$)/.test(change.path) &&
      user.tiers === undefined
    )
      user.tiers = structuredClone(effective.tiers);
    if (change.kind === "set") {
      setPath(user, change.path, change.value);
      scope = change.path;
    } else if (change.kind === "unset") {
      unsetPath(user, change.path);
      scope = change.path;
    } else if (change.kind !== "tier") {
      const tiers = structuredClone(effective.tiers);
      const stopped = this.tierStructure(change, { tiers, user, effective, undo: snapshot });
      if (stopped) return stopped;
      user.tiers = tiers;
      scope = "tiers";
    } else {
      const tiers = structuredClone(effective.tiers);
      const t = tiers[change.index];
      const p = change.patch;
      if (p.model) t.model = p.model;
      if (p.thinking) t.thinking = p.thinking;
      if (p.criteria) t.criteria = p.criteria;
      if (p.select) t.select = { ...t.select, ...p.select };
      user.tiers = tiers;
      scope = "tiers";
    }
    const { warnings } = validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), user));
    // A change that would make the router throw away a section, a tier or the tier list is refused rather
    // than written: the file would silently stop meaning what it says. What the file already had is not held against it.
    const before = new Set(baseline.map(warningText));
    const fatal = warnings.find((w) => w.fatal && !before.has(warningText(w)));
    if (fatal) return { status: "refused", why: `not saved: ${warningText(fatal)}` };
    writeUserConfig(file, user);
    if (snapshot) {
      snapshot.wrote = JSON.stringify(readUserConfig(file));
      this.history?.push(snapshot);
    }
    this.deps.reload();
    const section = scope.split(".")[0];
    return { status: "saved", warnings: warnings.filter((w) => w.path.split(/[.[]/)[0] === section) };
  }

  /** Changes made while the editor is open, newest last; undefined outside the editor. */
  private history: HistoryEntry[] | undefined;

  beginHistory(): void {
    this.history = [];
  }

  endHistory(): void {
    this.history = undefined;
  }

  undoDepth(): number {
    return this.history?.length ?? 0;
  }

  /** Put back the config file and learned stats as they were before the latest editor change. */
  undo(): string | undefined {
    const snap = this.history?.at(-1);
    if (!snap) return undefined;
    const file = this.deps.configFile;
    if (snap.wrote !== undefined && JSON.stringify(readUserConfig(file)) !== snap.wrote)
      throw new Error("the config file changed since this edit, so undoing it would discard those changes");
    writeUserConfig(file, snap.user);
    // Only once the restore has been written: a refused or failed undo keeps its entry.
    this.history?.pop();
    // Only the stats the change itself moved are put back; everything learned since stays.
    const learn = snap.learn;
    if (learn?.kind === "rename") this.deps.mutateLearning((s) => moveStats(s, learn.to, learn.from));
    else if (learn?.kind === "delete") {
      this.deps.mutateLearning((s) => {
        if (!s.tiers.has(learn.name)) s.tiers.set(learn.name, learn.stats);
      });
    }
    this.deps.reload();
    return snap.label;
  }

  /**
   * Add, rename, delete or reorder tiers in `tiers` (a copy of the effective list), repointing what
   * refers to a tier by name: routing.defaultTier, subagent mappings and learned stats. Returns why
   * nothing is to be saved, or undefined when `tiers`/`user` were edited.
   */
  private tierStructure(
    change: Exclude<ConfigChange, { kind: "set" | "unset" | "tier" }>,
    { tiers, user, effective, undo }: StructureEdit,
  ): Exclude<ChangeResult, { status: "saved" }> | undefined {
    const refused = (why: string): ChangeResult & { status: "refused" } => ({ status: "refused", why });
    const names = tiers.map((t) => t.name);
    const retarget = (from: string, to: string): void => {
      if (effective.routing.defaultTier === from) setPath(user, "routing.defaultTier", to);
      const rs = effective.routing.routeSubagents;
      for (const key of ["byRole", "byAgentName"] as const) {
        const map = rs[key];
        if (Object.values(map).includes(from))
          setPath(
            user,
            `routing.routeSubagents.${key}`,
            Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v === from ? to : v])),
          );
      }
    };
    switch (change.kind) {
      case "addTier": {
        const bad = tierNameError(change.name, names);
        if (bad) return refused(bad);
        tiers.push({
          name: change.name,
          model: ["auto"],
          select: defaultSelect(),
          thinking: "medium",
          criteria: `Tier ${change.name}.`,
        });
        return undefined;
      }
      case "renameTier": {
        const old = tiers[change.index]?.name;
        if (old === undefined) return refused("no such tier");
        if (old === change.name) return { status: "unchanged" };
        const bad = tierNameError(change.name, names, change.index);
        if (bad) return refused(bad);
        const to = change.name;
        tiers[change.index].name = to;
        retarget(old, to);
        this.deps.mutateLearning((s) => moveStats(s, old, to));
        if (undo) undo.learn = { kind: "rename", from: old, to };
        return undefined;
      }
      case "deleteTier": {
        if (tiers.length <= 2) return refused("the router needs at least 2 tiers");
        const [gone] = tiers.splice(change.index, 1);
        if (!gone) return refused("no such tier");
        retarget(gone.name, tiers[Math.min(change.index, tiers.length - 1)].name);
        this.deps.mutateLearning((s) => {
          const stats = s.tiers.get(gone.name);
          if (!stats) return;
          if (undo) undo.learn = { kind: "delete", name: gone.name, stats };
          s.tiers.delete(gone.name);
        });
        return undefined;
      }
      case "moveTier": {
        const j = change.index + change.dir;
        if (!tiers[change.index] || !tiers[j]) return { status: "unchanged" };
        [tiers[change.index], tiers[j]] = [tiers[j], tiers[change.index]];
        return undefined;
      }
    }
  }
}
