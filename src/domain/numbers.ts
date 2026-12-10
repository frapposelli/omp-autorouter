// Number helpers shared by the routing logic and the views.

/**
 * `value` held within [min, max]. When the range is empty (min > max) `min` wins, so clamping an
 * index into an empty list (`clamp(i, 0, length - 1)`) gives 0.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** `index` held within a list of `length` items; 0 for an empty list. */
export function clampIndex(index: number, length: number): number {
  return clamp(index, 0, length - 1);
}

/** `n` out of `d` as a percentage with one decimal ("66.7%"); "n/a" when there is nothing to divide by. */
export function percent(n: number, d: number): string {
  return d ? `${((100 * n) / d).toFixed(1)}%` : "n/a";
}
