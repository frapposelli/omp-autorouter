// Provider-agnostic model selection over omp's own catalog (ctx.models.list()).
// Tiers name "auto", explicit specs, role aliases, or ordered fallback lists; "auto" ranks the
// authenticated pool by catalog metadata (price → revision → context) and spreads tiers across it.
// The host's model facade is passed in.

import type { Candidate } from "./codes.ts";
import type { AutorouterConfig, TierConfig, TierSelect } from "./config.ts";
import type { ModelRef, ThinkingLevel } from "./types.ts";
import { EFFORTS, isEffort } from "./types.ts";

/**
 * Catalog fields the selector reads (all optional: providers fill them unevenly). omp's own `Model`
 * is assignable to this, and the selection functions are generic over it, so what the host passes in
 * is what it gets back.
 */
export interface CatalogModel extends ModelRef {
  name?: string;
  reasoning?: boolean;
  contextWindow?: number | null;
  cost?: { input?: number; output?: number };
  thinking?: { efforts?: readonly string[]; requiresEffort?: boolean } | null;
  identity?: { class?: string; family?: string; revision?: string } | null;
  /** Input modalities, e.g. ["text", "image"]. */
  input?: readonly string[];
}

/** What the current submission requires of a switch target. */
export interface SwitchNeeds {
  /** Tokens already in context plus the new prompt. */
  contextTokens: number;
  images: boolean;
  /** provider/id the session is on: staying there forces no compaction, so its window is not checked. */
  currentKey?: string;
}

/** Keep the target under this share of its window: a fuller switch would force compaction first. */
const CONTEXT_HEADROOM = 0.75;

/** Can `m` take this turn without compacting history or dropping attachments? Unknown metadata passes. */
function fits(m: CatalogModel, needs: SwitchNeeds | undefined): boolean {
  if (!needs) return true;
  const staying = needs.currentKey !== undefined && modelKey(m) === needs.currentKey;
  if (!staying && m.contextWindow && needs.contextTokens > m.contextWindow * CONTEXT_HEADROOM) return false;
  if (needs.images && m.input && !m.input.includes("image")) return false;
  return true;
}

export interface ModelFacade<M extends CatalogModel = CatalogModel> {
  list(): readonly M[];
  resolve(spec: string): M | undefined;
}

export function modelKey(m: ModelRef | undefined): string {
  return m ? `${m.provider}/${m.id}` : "";
}

/** Blended list price (input + output USD per 1M tokens); unknown counts as free. */
export function price(m: CatalogModel): number {
  return (m.cost?.input ?? 0) + (m.cost?.output ?? 0);
}

function globRegex(glob: string): RegExp {
  const body = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}$`, "i");
}

function matchesAny(key: string, globs: readonly string[]): boolean {
  return globs.some((g) => globRegex(g).test(key));
}

/** Numeric compare of dotted revisions ("5.5.0" > "5.2.0"); missing sorts lowest. */
function compareRevision(a?: string, b?: string): number {
  const pa = (a ?? "").split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = (b ?? "").split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const DATED = /-\d{8}$/;

/**
 * Newest revision per (provider, identity class, family); models without a family collapse
 * dated snapshots onto their undated alias ("x-20251001" → "x").
 */
function latestOnly<M extends CatalogModel>(models: readonly M[]): M[] {
  const best = new Map<string, M>();
  for (const m of models) {
    const fam = m.identity?.family;
    const group = fam ? `${m.provider}|${m.identity?.class ?? ""}|${fam}` : `${m.provider}|${m.id.replace(DATED, "")}`;
    const cur = best.get(group);
    if (!cur) {
      best.set(group, m);
      continue;
    }
    const rev = compareRevision(m.identity?.revision, cur.identity?.revision);
    // Same revision: prefer the undated alias, then the shorter id.
    if (rev > 0 || (rev === 0 && ((DATED.test(cur.id) && !DATED.test(m.id)) || m.id.length < cur.id.length)))
      best.set(group, m);
  }
  return [...best.values()];
}

/**
 * Parameter count named in a model id, in billions ("qwen4-35b-a3b" → 35, "lfm2.5-350m" → 0.35).
 * Among models of the same price (free local ones above all) it is the only capability signal there is.
 */
export function sizeHint(id: string): number | undefined {
  const m = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)([bm])(?![a-z0-9])/i.exec(id);
  if (!m) return undefined;
  const [, num, unit] = m;
  if (num === undefined || unit === undefined) return undefined;
  const n = Number.parseFloat(num);
  return unit.toLowerCase() === "b" ? n : n / 1000;
}

/** Ascending capability: price, then parameter count when both ids name one, then newer revision, shorter id, larger context. */
function capabilityOrder(a: CatalogModel, b: CatalogModel): number {
  const sa = sizeHint(a.id);
  const sb = sizeHint(b.id);
  return (
    price(a) - price(b) ||
    (sa !== undefined && sb !== undefined ? sa - sb : 0) ||
    compareRevision(a.identity?.revision, b.identity?.revision) ||
    b.id.length - a.id.length ||
    (a.contextWindow ?? 0) - (b.contextWindow ?? 0)
  );
}

/**
 * The same model listed twice: equal price, and one id is a path that contains the other
 * ("/models/Qwen4-35B-A3B/x.gguf" and its alias "qwen4-35b-a3b", or "openai/gpt-x" behind a proxy).
 */
function sameModel(a: CatalogModel, b: CatalogModel): boolean {
  if (a === b) return true;
  if (price(a) !== price(b)) return false;
  const [long, short] =
    a.id.length >= b.id.length ? [a.id.toLowerCase(), b.id.toLowerCase()] : [b.id.toLowerCase(), a.id.toLowerCase()];
  return short.length >= 3 && long.includes("/") && long.includes(short);
}

/** The global pool every `auto` tier draws from, ordered by ascending capability. */
export function buildPool<M extends CatalogModel>(models: readonly M[], cfg: AutorouterConfig["models"]): M[] {
  let pool = models.filter((m) => {
    const key = modelKey(m);
    if (cfg.include.length && !matchesAny(key, cfg.include)) return false;
    if (matchesAny(key, cfg.exclude)) return false;
    if (cfg.maxCost > 0 && price(m) > cfg.maxCost) return false;
    return true;
  });
  if (cfg.latestOnly) pool = latestOnly(pool);
  return pool.sort(capabilityOrder);
}

function applySelect<M extends CatalogModel>(pool: readonly M[], s: TierSelect): M[] {
  return pool.filter((m) => {
    const key = modelKey(m);
    if (s.include.length && !matchesAny(key, s.include)) return false;
    if (matchesAny(key, s.exclude)) return false;
    if (s.minContext > 0 && (m.contextWindow ?? 0) < s.minContext) return false;
    if (s.maxCost > 0 && price(m) > s.maxCost) return false;
    if (s.requireReasoning && !m.reasoning) return false;
    return true;
  });
}

/** What narrows a tier's choice for one turn, beyond its own filters. */
interface ResolveLimits {
  /** What the turn needs of the model (context size, image input). */
  needs?: SwitchNeeds;
  /** Models whose circuit is open: treated as unavailable, so the next candidate (or nearest pool model) wins. */
  blocked?: ReadonlySet<string>;
}

/**
 * `auto` pick for the tier at `rank.index` of `rank.count`. "position" maps the tier's rank onto the
 * ranked pool (lowest tier → cheapest, highest → most capable) using the tier's place in the full
 * pool, then takes the nearest model that also passes the tier's own filters.
 */
function autoPick<M extends CatalogModel>(
  pool: readonly M[],
  { index, count }: { index: number; count: number },
  s: TierSelect,
  { needs, blocked }: ResolveLimits,
): M | undefined {
  const eligible = applySelect(pool, s).filter((m) => fits(m, needs) && !blocked?.has(modelKey(m)));
  const [first] = eligible;
  if (first === undefined) return undefined;
  if (s.prefer === "cheapest") return first;
  if (s.prefer === "best") return eligible.at(-1);
  const target = count > 1 ? Math.round((index * (pool.length - 1)) / (count - 1)) : pool.length - 1;
  let best = first;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const m of eligible) {
    const d = Math.abs(pool.indexOf(m) - target);
    if (d < bestDist) {
      best = m;
      bestDist = d;
    }
  }
  // A model listed twice ranks as two entries; take the later one (the alias, not the file path).
  // Other models of the same price keep their own place, so equal prices still spread the tiers.
  return eligible.findLast((m) => sameModel(m, best)) ?? best;
}

export type TierResolution<M extends CatalogModel = CatalogModel> = {
  /** Every candidate looked at, in order; the last one is the model's unless all were passed over. */
  tried: Candidate[];
} & (
  | {
      model: M;
      /** The candidate that produced the model: "auto", a spec or a role alias. */
      via: string;
    }
  | { model?: undefined; via: "unresolved" }
);

export interface ResolveOptions<M> extends ResolveLimits {
  /** The tier's position in `cfg.tiers` (0 = lowest): where `auto` aims in the pool. */
  index: number;
  /** The ranked pool `auto` picks from. Built from the facade's list when omitted: pass it when resolving several tiers. */
  pool?: readonly M[];
}

/** First candidate of `tier` that resolves to an authenticated model that can take this turn. */
export function resolveTier<M extends CatalogModel>(
  tier: TierConfig,
  cfg: AutorouterConfig,
  facade: ModelFacade<M>,
  opts: ResolveOptions<M>,
): TierResolution<M> {
  const { index, needs, blocked } = opts;
  const pool = opts.pool ?? buildPool(facade.list(), cfg.models);
  const available = new Set(facade.list().map(modelKey));
  const tried: Candidate[] = [];
  for (const spec of tier.model) {
    if (spec === "auto") {
      const m = autoPick(pool, { index, count: cfg.tiers.length }, tier.select, opts);
      tried.push(m ? { spec } : { spec, rejected: "no fit" });
      if (m) return { model: m, via: "auto", tried };
      continue;
    }
    const m = facade.resolve(spec);
    if (!m || !available.has(modelKey(m))) {
      tried.push({ spec, rejected: "unavailable" });
      continue;
    }
    if (blocked?.has(modelKey(m))) {
      tried.push({ spec, rejected: "circuit open" });
      continue;
    }
    if (!fits(m, needs)) {
      const noImages = needs?.images && m.input && !m.input.includes("image");
      tried.push({ spec, rejected: noImages ? "no image input" : "context" });
      continue;
    }
    tried.push({ spec });
    return { model: m, via: spec, tried };
  }
  return { via: "unresolved", tried };
}

/**
 * Map a tier's thinking level onto what the model accepts: non-reasoning models get no
 * thinking change; "off" on a model that requires an effort becomes its lowest effort;
 * unsupported efforts snap to the nearest supported one (ties go up). A model that lists no
 * effort the router knows is left with the level as configured.
 */
export function effectiveThinking(level: ThinkingLevel, m: CatalogModel): ThinkingLevel {
  if (level === "default" || level === "auto") return level;
  if (m.reasoning === false) return "default";
  const efforts = (m.thinking?.efforts ?? []).filter(isEffort);
  const [lowest] = efforts;
  if (lowest === undefined) return level;
  if (level === "off") return m.thinking?.requiresEffort ? lowest : "off";
  if (efforts.includes(level)) return level;
  const want = EFFORTS.indexOf(level);
  let best = lowest;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const e of efforts) {
    const i = EFFORTS.indexOf(e);
    const d = Math.abs(i - want);
    if (d < bestDist || (d === bestDist && i > want)) {
      best = e;
      bestDist = d;
    }
  }
  return best;
}

/** The thinking level a tier gets on model `m`: clamped to what `m` supports unless clamping is turned off. */
export function tierThinking(tier: TierConfig, m: CatalogModel, cfg: AutorouterConfig): ThinkingLevel {
  return cfg.models.clampThinking ? effectiveThinking(tier.thinking, m) : tier.thinking;
}
