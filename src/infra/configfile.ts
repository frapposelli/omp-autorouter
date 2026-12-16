// The user's config file: where it lives, reading and writing it, and loading the effective config.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AutorouterConfig, ConfigWarning } from "../domain/config.ts";
import { DEFAULT_CONFIG, validateConfig } from "../domain/config.ts";
import { errorCode, errorMessage, isRecord } from "../domain/textutil.ts";

/**
 * The directory of the omp profile this session runs under (`omp --profile <name>`), when that profile carries its
 * own `autorouter.json`. Such a profile routes with its own tiers and keeps its own state; one without the file
 * shares the user's.
 */
function profileDir(env: NodeJS.ProcessEnv): string | undefined {
  const dir = env.PI_CODING_AGENT_DIR;
  if (!env.OMP_PROFILE || !dir) return undefined;
  return fs.existsSync(path.join(dir, "autorouter.json")) ? dir : undefined;
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMP_AUTOROUTER_CONFIG) return env.OMP_AUTOROUTER_CONFIG;
  const profile = profileDir(env);
  if (profile) return path.join(profile, "autorouter.json");
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "omp-autorouter", "config.json");
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMP_AUTOROUTER_STATE) return env.OMP_AUTOROUTER_STATE;
  const profile = profileDir(env);
  if (profile) return path.join(profile, "autorouter-state");
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "omp-autorouter");
}

/** Raw user overrides on disk ({} if missing). Throws on unparsable JSON. */
export function readUserConfig(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return {};
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${file}: top level must be a JSON object`);
  return parsed;
}

export function writeUserConfig(file: string, data: Record<string, unknown>): void {
  // A config that is a symlink (dotfile managers) is updated in place: renaming over the link would replace it.
  let target = file;
  let mode = 0o600;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, target);
}

/**
 * The config in effect: the defaults, the user's file over them, validated. `env` is where the kill
 * switch OMP_AUTOROUTER_DISABLED is read.
 */
export function loadConfig(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  config: AutorouterConfig;
  warnings: ConfigWarning[];
  file: string;
} {
  let user: Record<string, unknown> = {};
  const pre: ConfigWarning[] = [];
  try {
    user = readUserConfig(file);
  } catch (err) {
    pre.push({ path: "", message: `config ${file}: ${errorMessage(err)}; using defaults`, fatal: true });
  }
  let config: AutorouterConfig;
  let warnings: ConfigWarning[];
  try {
    ({ config, warnings } = validateConfig(user));
  } catch (err) {
    // Loading must never throw: an extension that cannot load its config cannot offer /router to fix it.
    pre.push({ path: "", message: `config ${file}: ${errorMessage(err)}; using defaults`, fatal: true });
    ({ config, warnings } = validateConfig(structuredClone(DEFAULT_CONFIG)));
  }
  if (env.OMP_AUTOROUTER_DISABLED && env.OMP_AUTOROUTER_DISABLED !== "0") config.enabled = false;
  return { config, warnings: [...pre, ...warnings], file };
}
