// Persistent state: append-only JSONL logs + atomic JSON documents under the state dir.
// Pure module (node:fs / node:path only).

import * as fs from "node:fs";
import * as path from "node:path";

const LOCK_WAIT_MS = 400;
const STALE_LOCK_MS = 5000;
const pause = new Int32Array(new SharedArrayBuffer(4));

/** Create `lock` exclusively, waiting briefly for another holder. False when it could not be had in time. */
function acquireLock(lock: string): boolean {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) {
        fs.unlinkSync(lock);
        continue;
      }
    } catch {
      continue; // released between the two calls
    }
    if (Date.now() >= deadline) return false;
    Atomics.wait(pause, 0, 0, 4);
  }
}

export class Store {
  constructor(readonly dir: string) {}

  file(name: string): string {
    return path.join(this.dir, name);
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  appendJsonl(name: string, record: unknown): void {
    this.ensureDir();
    fs.appendFileSync(this.file(name), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  /** All parseable records (malformed lines skipped). `limit` keeps the newest N. */
  readJsonl<T>(name: string, limit?: number): T[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file(name), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const lines = text.split("\n");
    const out: T[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        continue;
      }
      if (limit !== undefined && out.length >= limit) break;
    }
    return out.reverse();
  }

  readJson<T>(name: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file(name), "utf8")) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (err instanceof SyntaxError) return undefined;
      throw err;
    }
  }

  writeJson(name: string, data: unknown): void {
    this.ensureDir();
    const file = this.file(name);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /**
   * Read-modify-write of a JSON document under a lock file, so two omp processes sharing the state
   * directory cannot overwrite each other's update with a stale in-memory copy. `fn` gets the document
   * as it is on disk now. The lock is advisory and short-lived: one older than STALE_LOCK_MS (its
   * holder died) is taken over, and after LOCK_WAIT_MS the update goes ahead unlocked rather than
   * stall the session.
   */
  update<T>(name: string, fn: (current: unknown) => T): T {
    this.ensureDir();
    const lock = `${this.file(name)}.lock`;
    const held = acquireLock(lock);
    try {
      const next = fn(this.readJson(name));
      this.writeJson(name, next);
      return next;
    } finally {
      if (held) {
        try {
          fs.unlinkSync(lock);
        } catch {
          // Already gone (taken over as stale): nothing to release.
        }
      }
    }
  }

  writeText(name: string, text: string): string {
    this.ensureDir();
    const file = this.file(name);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  }
}

export const DECISIONS_FILE = "decisions.jsonl";
export const LEARNING_FILE = "learning.json";
export const CORPUS_FILE = "corpus.jsonl";
