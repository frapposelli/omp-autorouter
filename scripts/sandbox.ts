// A real omp, this working tree's extension, a scripted judge and a throwaway home directory:
//
//   bun run sandbox -- "/router status" "/router test tier:complex design the cache"
//
// Each argument is one `/router …` command; its report is printed as the user would read it. Nothing
// of yours is read or written (omp gets an empty HOME, the router its own config and state), no model
// is called (slash commands do not invoke the agent, and the judge is scripts/fake-judge.ts), and the
// directory is removed at the end unless --keep is given.
//
//   --config '<json>'   the router's config file for this run
//   --judge down        the judge answers every request with an error
//   --omp <command>     run this omp instead of the one pinned in devDependencies (e.g. --omp omp)
//   --keep              keep the sandbox directory and print its path
//
// As a module, `startSandbox()` gives the same thing to a test (e2e/host.e2e.ts).

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "../src/domain/textutil.ts";
import { plainRows, storedRows } from "../src/view/report.ts";

const REPO = path.resolve(import.meta.dirname, "..");
/** omp as pinned in devDependencies: the version the type check is made against. */
const PINNED_OMP: [string, ...string[]] = [
  process.execPath,
  path.join(REPO, "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"),
];
const READY_TIMEOUT_MS = 60_000;
const REPLY_TIMEOUT_MS = 30_000;

export interface SandboxOptions {
  /** The router's config file (default: none, so the defaults apply). */
  config?: unknown;
  /** "down": the judge answers every request with an error. */
  judge?: "up" | "down";
  /** The omp command line to run (default: the pinned one, on this runtime). */
  omp?: string[];
  /**
   * A model provider for omp (scripts/fake-model.ts): declared as provider `sandbox` with the models
   * `small` and `big`, the session starting on `sandbox/small`. Without it omp has no model and only
   * `/router` commands (which never reach one) can be run.
   */
  modelServer?: { baseUrl: string };
}

/** What omp did with one command. */
export interface Reply {
  /** The report the command answered with, as plain text; "" when it only notified. */
  report: string;
  /** Notifications shown while it ran (`ctx.ui.notify`). */
  notices: string[];
  /** Whether omp passed the text on to the model: false for every `/router` command. */
  agentInvoked: boolean;
}

export interface Sandbox {
  /** The sandbox directory: `config.json`, `state/` and omp's `home/`. */
  dir: string;
  configFile: string;
  stateDir: string;
  /** Run one command (or, with a `modelServer`, one prompt) and wait for omp to finish with it. */
  send(command: string): Promise<Reply>;
  /** Stop omp. The directory stays: remove it when you are done with it. */
  close(): Promise<void>;
}

export async function startSandbox(opts: SandboxOptions = {}): Promise<Sandbox> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autorouter-sandbox-"));
  const home = path.join(dir, "home");
  const configFile = path.join(dir, "config.json");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(home);
  if (opts.config !== undefined) fs.writeFileSync(configFile, JSON.stringify(opts.config, null, 2));
  if (opts.modelServer) {
    const agentDir = path.join(home, ".omp", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const model = (id: string) =>
      `      - id: ${id}\n        name: ${id}\n        api: openai-completions\n        reasoning: false\n        input: [text]\n        contextWindow: 100000\n        maxTokens: 4096\n        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }\n`;
    fs.writeFileSync(
      path.join(agentDir, "models.yml"),
      `providers:\n  sandbox:\n    baseUrl: ${opts.modelServer.baseUrl}\n    apiKey: sandbox-not-a-key\n    api: openai-completions\n    models:\n${model("small")}${model("big")}`,
    );
  }
  const [exe = PINNED_OMP[0], ...args] = opts.omp ?? PINNED_OMP;
  // The pinned omp is a script: the runtime that runs this file runs it too, as Bun.
  const asBun = opts.omp ? {} : { BUN_BE_BUN: "1" };
  const child = spawn(
    exe,
    [
      ...args,
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      ...(opts.modelServer ? ["--model", "sandbox/small"] : []),
      "-e",
      path.join(REPO, "index.ts"),
    ],
    {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        ...asBun,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_STATE_HOME: path.join(home, ".state"),
        XDG_DATA_HOME: path.join(home, ".data"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        // omp refuses to start without a provider. No request is ever made with this: `/router` commands
        // do not invoke the agent, and the judge is the script below.
        ANTHROPIC_API_KEY: "sandbox-not-a-key",
        OMP_AUTOROUTER_CONFIG: configFile,
        OMP_AUTOROUTER_STATE: stateDir,
        // The gateway child is started without BUN_BE_BUN (src/infra/gateway.ts), so it is put back here.
        OMP_AUTOROUTER_GATEWAY: JSON.stringify([
          "/usr/bin/env",
          "BUN_BE_BUN=1",
          `FAKE_JUDGE=${opts.judge ?? "up"}`,
          process.execPath,
          path.join(REPO, "scripts/fake-judge.ts"),
        ]),
      },
    },
  );
  try {
    return await drive(child, { dir, configFile, stateDir });
  } catch (err) {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** Speaks omp's RPC mode: JSON lines in both directions. */
async function drive(
  child: ChildProcessWithoutNullStreams,
  where: Pick<Sandbox, "dir" | "configFile" | "stateDir">,
): Promise<Sandbox> {
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const exited = Promise.withResolvers<void>();
  child.on("exit", () => exited.resolve());
  // The command could not be started at all (no such file): there will be no exit event.
  child.on("error", (err) => {
    stderr += err.message;
    exited.resolve();
  });

  /** Called with every event omp writes; replaced for the duration of each wait. */
  let onEvent: (event: Record<string, unknown>) => void = () => {};
  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (isRecord(event)) onEvent(event);
    }
  });

  /** Waits until `done` answers something for an event, omp exits, or `ms` pass. */
  function until<T>(what: string, ms: number, done: (event: Record<string, unknown>) => T | undefined): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const fail = (why: string): void => reject(new Error(`${what}: ${why}${stderr ? `\nomp said:\n${stderr}` : ""}`));
    const timer = setTimeout(() => fail(`nothing after ${ms / 1000}s`), ms);
    void exited.promise.then(() => fail("omp exited"));
    onEvent = (event) => {
      const result = done(event);
      if (result !== undefined) resolve(result);
    };
    return promise.finally(() => {
      clearTimeout(timer);
      onEvent = () => {};
    });
  }

  await until("waiting for omp to start", READY_TIMEOUT_MS, (e) => (e.type === "ready" ? true : undefined));

  let nextId = 1;
  return {
    ...where,
    async send(command) {
      const id = String(nextId++);
      const reply: Reply = { report: "", notices: [], agentInvoked: false };
      const finished = until(`waiting for the answer to "${command}"`, REPLY_TIMEOUT_MS, (e) => {
        if (e.type === "message_end" && isRecord(e.message) && isRecord(e.message.details)) {
          const rows = storedRows(e.message.details.rows);
          if (rows) reply.report = plainRows(rows);
        }
        if (e.type === "extension_ui_request" && e.method === "notify" && typeof e.message === "string")
          reply.notices.push(e.message);
        if (e.type !== "prompt_result" || e.id !== id) return undefined;
        reply.agentInvoked = e.agentInvoked === true;
        return reply;
      });
      child.stdin.write(`${JSON.stringify({ id, type: "prompt", message: command })}\n`);
      return finished;
    },
    async close() {
      child.stdin.end();
      child.kill();
      await exited.promise;
    },
  };
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv.splice(i, 2)[1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  const config = flag(argv, "--config");
  const judge = flag(argv, "--judge");
  const omp = flag(argv, "--omp");
  const keep = argv.includes("--keep");
  const commands = argv.filter((a) => a !== "--keep" && a !== "--");
  const notCommands = commands.filter((c) => !c.startsWith("/"));
  if (!commands.length || notCommands.length || (judge !== undefined && judge !== "down")) {
    console.error(
      [
        "usage: bun run sandbox -- [--config '<json>'] [--judge down] [--omp <command>] [--keep] \"/router …\" …",
        notCommands.length
          ? `Only slash commands are run: "${notCommands[0]}" would be sent to a model, and the sandbox has none.`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    return 2;
  }
  const sandbox = await startSandbox({
    config: config === undefined ? undefined : (JSON.parse(config) as unknown),
    judge: judge === "down" ? "down" : "up",
    omp: omp?.split(" "),
  });
  try {
    for (const command of commands) {
      const reply = await sandbox.send(command);
      console.log(`❯ ${command}`);
      for (const notice of reply.notices) console.log(`(notice) ${notice}`);
      if (reply.report) console.log(reply.report);
      console.log("");
    }
    return 0;
  } finally {
    await sandbox.close();
    if (keep) console.log(`sandbox kept: ${sandbox.dir}`);
    else fs.rmSync(sandbox.dir, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
