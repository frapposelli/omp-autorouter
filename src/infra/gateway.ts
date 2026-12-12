// `omp auth-gateway stdio` as the transport to omp's judge models: omp resolves the selector
// (roles, fallback chains, models.yml judges), supplies credentials, and translates the System One
// body to each judgment API. One child per router; it exits on its own when our stdin closes.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { cleanText, errorMessage, isRecord } from "../domain/textutil.ts";
import type { GatewayResponse, GatewayTransport } from "../domain/transport.ts";
import { GatewayUnavailableError } from "../domain/transport.ts";

interface Waiter {
  /** The child this request was written to: only its exit may fail it, only its output may answer it. */
  child: ChildProcessWithoutNullStreams;
  resolve(r: GatewayResponse): void;
  reject(e: Error): void;
}

/** A gateway line longer than this is not a judge answer: the child is dropped instead of buffered without bound. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

/** One JSON document per line. U+2028/U+2029 are valid inside JSON strings but split lines in line-reading libraries. */
export function encodeLine(value: unknown): string {
  return `${JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")}\n`;
}

/** Lazily spawned, restarted after exit; requests are multiplexed by id over JSON lines. */
export class StdioGateway implements GatewayTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 1;
  private readonly waiting = new Map<number, Waiter>();
  private stderrTail = "";

  /** `env` is the environment the child is given (minus BUN_BE_BUN, see `start`). */
  constructor(
    private readonly command: readonly string[],
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Start the child now (e.g. at session start) so the first prompt does not pay its startup. */
  warm(): void {
    this.start().catch(() => {});
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const [cmd, ...args] = this.command;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.ready = promise;
    // Callers may stop waiting (deadline, close()); a later rejection must not go unhandled.
    promise.catch(() => {});
    let child: ChildProcessWithoutNullStreams;
    try {
      // BUN_BE_BUN would turn the omp binary into the Bun CLI ("Script not found auth-gateway").
      const { BUN_BE_BUN: _bun, ...env } = this.env;
      if (cmd === undefined) throw new Error("the command is empty");
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env });
    } catch (err) {
      this.ready = undefined;
      return Promise.reject(
        new GatewayUnavailableError(`cannot start ${this.command.join(" ")}: ${errorMessage(err)}`),
      );
    }
    this.child = child;
    let isReady = false;
    const onLine = (line: string) => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(msg)) return;
      if (msg.ready === true) {
        isReady = true;
        resolve();
        return;
      }
      if (typeof msg.id !== "number") return;
      const w = this.waiting.get(msg.id);
      if (!w || w.child !== child) return;
      this.waiting.delete(msg.id);
      w.resolve({ status: typeof msg.status === "number" ? msg.status : 0, body: msg.body });
    };
    // Split on "\n" only (readline also splits on U+2028/U+2029) and bound what is buffered.
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.length > MAX_LINE_BYTES) return fail("sent an oversized line");
        onLine(line);
      }
      if (buffered.length > MAX_LINE_BYTES) fail("sent an oversized line");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-500);
    });
    const fail = (why: string) => {
      const err = new GatewayUnavailableError(
        `omp auth-gateway ${why}${this.stderrTail ? `: ${cleanText(this.stderrTail)}` : ""}`,
      );
      if (!isReady) reject(err);
      // Only this child's requests: a restarted child may already have taken new ones.
      for (const [id, w] of this.waiting) {
        if (w.child !== child) continue;
        this.waiting.delete(id);
        w.reject(err);
      }
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
      }
      if (child.exitCode === null && !child.killed) child.kill();
    };
    child.on("error", (err) => fail(`failed: ${err.message}`));
    child.on("exit", (code, signal) => fail(`exited (${signal ?? code})`));
    // A write racing the child's death (EPIPE) must not surface as an unhandled stream error.
    child.stdin.on("error", (err) => fail(`stdin: ${err.message}`));
    // Don't keep the host alive for an idle gateway.
    child.unref();
    return promise;
  }

  async request(
    path: string,
    body: unknown,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<GatewayResponse> {
    // One deadline covers startup and the request: a gateway that never reports ready must not
    // hold every prompt until the host's handler budget.
    const signals = [opts.signal, opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined].filter(
      (s): s is AbortSignal => !!s,
    );
    const abort = signals.length ? AbortSignal.any(signals) : undefined;
    await this.startWithin(abort, opts);
    const child = this.child;
    if (!child) throw new GatewayUnavailableError("omp auth-gateway is not running");
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<GatewayResponse>();
    this.waiting.set(id, { child, resolve, reject });
    const onAbort = () => {
      // The gateway cannot cancel an in-flight request; drop our interest in its answer.
      if (this.waiting.delete(id)) reject(abort?.reason ?? new Error("aborted"));
    };
    if (abort?.aborted) onAbort();
    abort?.addEventListener("abort", onAbort, { once: true });
    child.stdin.write(encodeLine(body === undefined ? { id, path, method: "GET" } : { id, path, body }));
    try {
      return await promise;
    } finally {
      abort?.removeEventListener("abort", onAbort);
    }
  }

  private async startWithin(
    abort: AbortSignal | undefined,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void> {
    const ready = this.start();
    if (!abort) return ready;
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(abort.reason);
    if (abort.aborted) onAbort();
    abort.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([ready, aborted]);
    } catch (err) {
      if (err instanceof GatewayUnavailableError) throw err;
      if (opts.signal?.aborted) throw err;
      // Startup outlived the deadline: stop the child so the next attempt starts clean.
      this.close();
      throw new GatewayUnavailableError(`omp auth-gateway not ready within ${opts.timeoutMs}ms`);
    } finally {
      abort.removeEventListener("abort", onAbort);
    }
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    // Closing stdin lets it answer what is in flight and exit; kill as a backstop.
    child?.stdin.end();
    child?.kill();
  }
}

/**
 * The command that speaks the judge gateway protocol: `omp auth-gateway stdio`, run with the omp
 * executable this extension is loaded in (a compiled Bun binary) or `omp` from PATH.
 * OMP_AUTOROUTER_GATEWAY, a JSON array of strings, replaces it: `bun run sandbox` uses that to put a
 * scripted judge behind a real omp. A value that is not such an array is not used, and `problem` says so.
 */
export function gatewayCommand(env: NodeJS.ProcessEnv = process.env): { command: string[]; problem?: string } {
  const exe = /(^|\/)omp$/.test(process.execPath) ? process.execPath : "omp";
  const own = [exe, "auth-gateway", "stdio"];
  const raw = env.OMP_AUTOROUTER_GATEWAY;
  if (!raw) return { command: own };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x): x is string => typeof x === "string"))
    return { command: parsed };
  return {
    command: own,
    problem: 'OMP_AUTOROUTER_GATEWAY is not a JSON array of strings (like ["cmd", "arg"]): using omp\'s own gateway',
  };
}
