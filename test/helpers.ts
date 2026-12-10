// What the test files share: fixtures, fakes of the host and of the judge gateway, and the sandbox.

import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AutorouterConfig, ChangeResult } from "../src/domain/config.ts";
import { DEFAULT_CONFIG, deepMerge, validateConfig } from "../src/domain/config.ts";
import type { GatewayResponse, GatewayTransport } from "../src/domain/transport.ts";
import type { CatalogModel } from "../src/domain/models.ts";
import { parseLogRecord } from "../src/domain/records.ts";
import { isRecord } from "../src/domain/textutil.ts";
import type { LoggedDecision, OutcomeRecord } from "../src/domain/types.ts";
import { DECISIONS_FILE, Store } from "../src/infra/store.ts";

/** What a test's router is given instead of the user's files and environment. */
interface Sandbox {
  /** A directory of the test's own, removed after it. */
  dir: string;
  configFile: string;
  stateDir: string;
  /** For `new Autorouter(pi, { ...box.deps, … })`: this test's files, and an empty environment. */
  deps: { configFile: string; stateDir: string; env: NodeJS.ProcessEnv };
}

let sandbox: Sandbox | undefined;

/**
 * Call once at the top of a test file. Each test then gets a fresh directory with its own config file
 * path and state directory, so no test reads the environment, the user's files, or another test's.
 */
export function useSandbox(): Sandbox {
  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autorouter-test-"));
    const configFile = path.join(dir, "config.json");
    const stateDir = path.join(dir, "state");
    sandbox = { dir, configFile, stateDir, deps: { configFile, stateDir, env: {} } };
  });
  afterEach(() => {
    if (sandbox) fs.rmSync(sandbox.dir, { recursive: true, force: true });
    sandbox = undefined;
  });
  const current = (): Sandbox => {
    if (!sandbox) throw new Error("the sandbox exists only while a test runs");
    return sandbox;
  };
  return {
    get dir() {
      return current().dir;
    },
    get configFile() {
      return current().configFile;
    },
    get stateDir() {
      return current().stateDir;
    },
    get deps() {
      return current().deps;
    },
  };
}

/** Display width as the terminal sees it (Bun's own measure, independent of the code under test), markup stripped. */
export const cellW = (s: string) => Bun.stringWidth(s.replace(/<\/?[a-zA-Z]*>/g, ""));
export const cfgWith = (over: unknown): AutorouterConfig =>
  validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), over)).config;
export const TIERS = ["simple", "standard", "complex"];
// ── policy / learning ───────────────────────────────────────────────────────
export const noLearning = { bias: {}, gates: {} };
export const SAVED: ChangeResult = { status: "saved", warnings: [] };
/** Lets every promise that is already settled run its continuations: one turn of the event loop, no waiting. */
export function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}
// ── provider-agnostic model pool ────────────────────────────────────────────
// A mixed catalog: free local model, two cloud families with older/dated duplicates, one non-reasoning model.
export const CATALOG: CatalogModel[] = [
  {
    provider: "cloud",
    id: "top-20250101",
    cost: { input: 5, output: 25 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] },
    identity: { class: "c", family: "top", revision: "1.0.0" },
  },
  {
    provider: "local",
    id: "qwen",
    cost: { input: 0, output: 0 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "xhigh"], requiresEffort: true },
    identity: { class: "qwen", revision: "4.0.0" },
    contextWindow: 130000,
  },
  { provider: "local", id: "/models/qwen.gguf", cost: { input: 0, output: 0 }, reasoning: true, contextWindow: 130048 },
  {
    provider: "cloud",
    id: "mid-1",
    cost: { input: 3, output: 15 },
    reasoning: true,
    identity: { class: "c", family: "mid", revision: "1.0.0" },
  },
  {
    provider: "cloud",
    id: "mid-2",
    cost: { input: 2, output: 10 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high"] },
    identity: { class: "c", family: "mid", revision: "2.0.0" },
    contextWindow: 1_000_000,
  },
  {
    provider: "cloud",
    id: "top",
    cost: { input: 5, output: 25 },
    reasoning: true,
    thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] },
    identity: { class: "c", family: "top", revision: "1.0.0" },
  },
  { provider: "other", id: "plain", cost: { input: 40, output: 40 }, reasoning: false },
];
export const facade = (list: readonly CatalogModel[] = CATALOG, aliases: Record<string, CatalogModel> = {}) => ({
  list: () => list,
  resolve: (s: string) => aliases[s] ?? CATALOG.find((m) => `${m.provider}/${m.id}` === s || m.id === s),
});
export const key = (m?: CatalogModel) => (m ? `${m.provider}/${m.id}` : undefined);
export class FakeGateway implements GatewayTransport {
  calls: Array<{ path: string; body: unknown }> = [];
  closed = false;
  /** When set, replies wait for it: a classification "in flight". */
  hold: Promise<void> | undefined;
  constructor(private readonly reply: (path: string, body: unknown) => GatewayResponse | Error) {}
  async request(path: string, body: unknown): Promise<GatewayResponse> {
    this.calls.push({ path, body });
    if (this.hold) await this.hold;
    const r = this.reply(path, body);
    if (r instanceof Error) throw r;
    return r;
  }
  close(): void {
    this.closed = true;
  }
}
// ── extension integration (mock host) ───────────────────────────────────────
export function mockHost(classifierChoice: () => string | Error) {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers: Record<string, Handler> = {};
  type Command = { handler: (args: string, ctx: unknown) => unknown };
  const commands: Record<string, Command> = {};
  type FakeModel = CatalogModel;
  const models = facade();
  const host = {
    current: { provider: "p", id: "start" } as FakeModel,
    thinking: "medium",
    setModelCalls: [] as FakeModel[],
    entries: [] as unknown[],
    notifications: [] as string[],
    logs: [] as string[],
    status: "",
    messages: [] as unknown[],
  };
  const pi = {
    on: (ev: string, h: Handler) => (handlers[ev] = h),
    registerCommand: (n: string, def: Command) => (commands[n] = def),
    setLabel: () => {},
    setModel: (m: FakeModel) => {
      host.setModelCalls.push(m);
      host.current = m;
      return Promise.resolve(true);
    },
    getThinkingLevel: () => host.thinking,
    setThinkingLevel: (l: string) => (host.thinking = l),
    appendEntry: (_t: string, d: unknown) => host.entries.push(d),
    sendMessage: (m: unknown) => host.messages.push(m),
    logger: { warn: (m: string) => host.logs.push(`warn ${m}`), error: (m: string) => host.logs.push(`error ${m}`) },
  };
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 1200 }),
    agent: { kind: "main", name: "main" },
    models: { current: () => host.current, resolve: models.resolve, list: models.list },
    sessionManager: { getBranch: () => [], getSessionId: () => "sess-1" },
    ui: {
      notify: (m: string) => host.notifications.push(m),
      setStatus: (_k: string, t: string) => (host.status = t),
      theme: { fg: (_t: string, s: string) => s },
    },
  };
  const gateway = new FakeGateway(() => {
    const c = classifierChoice();
    if (c instanceof Error) return { status: 502, body: {} };
    const probs = Object.fromEntries(TIERS.map((t) => [t, t === c ? 0.9 : 0.05]));
    return {
      status: 200,
      body: { model: "jev", answers: { tier: { type: "choice", choice: c, confidence: 0.9, probabilities: probs } } },
    };
  });
  // Test doubles implement only the host members the router touches.
  return {
    handlers,
    commands,
    host,
    ctx: ctx as unknown as ExtensionContext,
    pi: pi as unknown as ExtensionAPI,
    gateway,
  };
}
// A deterministic generator so any failing key sequence reproduces from its seed.
export function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}
export const LOGGED_DECISION = {
  v: 1,
  kind: "decision",
  id: "mabc-1",
  ts: 1_700_000_000_000,
  sessionId: "s",
  trigger: "input",
  promptHash: "0123456789abcdef",
  evaluator: "omp",
  evaluatorModel: "jev-1",
  classified: "simple",
  confidence: 0.9,
  probabilities: { simple: 0.9, standard: 0.05, complex: 0.05 },
  bias: { simple: 0, standard: 0, complex: 0 },
  gates: { simple: 0, standard: 0, complex: 0 },
  selectedTier: "simple",
  action: "switch",
  reason: "classified",
  targetSpec: "auto",
  targetModelId: "local/qwen",
  latencyMs: 12,
  contextTokens: 100,
  rubric: 1,
};
export const LOGGED_OUTCOME = {
  v: 1,
  kind: "outcome",
  id: "mabc-1",
  ts: 1_700_000_000_500,
  tier: "simple",
  reward: -1,
  source: "explicit",
};

/** The decision log of a state directory, read as the router reads it. */
export function readLog(stateDir: string): { decisions: LoggedDecision[]; outcomes: OutcomeRecord[] } {
  const records = new Store(stateDir).readJsonl(DECISIONS_FILE, parseLogRecord);
  return {
    decisions: records.filter((r) => r.kind === "decision"),
    outcomes: records.filter((r) => r.kind === "outcome"),
  };
}

/** `value` as it comes back from a JSON file. */
export function viaJson(value: unknown): Record<string, unknown> {
  const raw: unknown = JSON.parse(JSON.stringify(value));
  if (!isRecord(raw)) throw new Error("not a JSON object");
  return raw;
}
