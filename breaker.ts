// Per-model circuit breaker. A model that keeps failing right after the router switched to it is
// taken out of rotation for a cooldown, so routing stops walking the session back into it.
//
//   closed ──(failureThreshold failures in a row)──▶ open ──(cooldownMs elapsed)──▶ half-open
//      ▲                                                                                 │
//      └──────────────────────────── a successful turn ◀─────────── one trial ──────────┘
//   (a failed trial reopens the circuit with a fresh cooldown)
//
// Pure and in-memory: the clock is injected, nothing is persisted, `reset` clears it.

import type { AutorouterConfig } from "./config.ts";

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitStatus {
  key: string;
  state: CircuitState;
  /** Consecutive failures (the threshold once open). */
  failures: number;
  lastFailure?: string;
  lastFailureAt?: number;
  /** Milliseconds until an open circuit allows a trial; 0 otherwise. */
  retryInMs: number;
}

interface Entry {
  failures: number;
  openedAt?: number;
  lastFailure?: string;
  lastFailureAt?: number;
}

export class CircuitBreaker {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly cfg: () => AutorouterConfig["circuitBreaker"],
    private readonly now: () => number = Date.now,
  ) {}

  private stateOf(e: Entry | undefined): CircuitState {
    const c = this.cfg();
    if (!c.enabled || !e || e.failures < c.failureThreshold || e.openedAt === undefined) return "closed";
    return this.now() - e.openedAt < c.cooldownMs ? "open" : "half-open";
  }

  state(key: string): CircuitState {
    return this.stateOf(this.entries.get(key));
  }

  /** Models the router must not switch to right now. Half-open models are allowed (the trial). */
  blocked(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const [key, e] of this.entries) if (this.stateOf(e) === "open") out.add(key);
    return out;
  }

  /** Record a failure of a model the router had put the session on. Returns true when it opened the circuit. */
  failure(key: string, why: string): boolean {
    const c = this.cfg();
    if (!c.enabled || !key) return false;
    const e = this.entries.get(key) ?? { failures: 0 };
    const before = this.stateOf(e);
    e.failures++;
    e.lastFailure = why;
    e.lastFailureAt = this.now();
    if (e.failures >= c.failureThreshold) e.openedAt = this.now();
    this.entries.set(key, e);
    return before !== "open" && this.stateOf(e) === "open";
  }

  /** A turn on this model finished cleanly: forget its failures and close the circuit. */
  success(key: string): void {
    this.entries.delete(key);
  }

  /** Close one circuit (or all). Returns how many entries were cleared. */
  reset(key?: string): number {
    if (key === undefined) {
      const n = this.entries.size;
      this.entries.clear();
      return n;
    }
    return this.entries.delete(key) ? 1 : 0;
  }

  /** Every model with failures on record, open circuits first. */
  snapshot(): CircuitStatus[] {
    const c = this.cfg();
    const rank: Record<CircuitState, number> = { open: 0, "half-open": 1, closed: 2 };
    return [...this.entries]
      .map(([key, e]): CircuitStatus => {
        const state = this.stateOf(e);
        return {
          key,
          state,
          failures: e.failures,
          lastFailure: e.lastFailure,
          lastFailureAt: e.lastFailureAt,
          retryInMs:
            state === "open" && e.openedAt !== undefined ? Math.max(0, c.cooldownMs - (this.now() - e.openedAt)) : 0,
        };
      })
      .sort((a, b) => rank[a.state] - rank[b.state] || a.key.localeCompare(b.key));
  }
}
