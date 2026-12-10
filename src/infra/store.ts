// Persistent state: append-only JSONL logs + atomic JSON documents under the state dir.

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorCode, errorMessage, isRecord } from "../domain/textutil.ts";
import type { Json } from "../domain/types.ts";

/** A JSON document that did not parse. It was moved aside, so it is neither lost nor read again. */
export class CorruptFileError extends Error {
  constructor(
    file: string,
    /** Where the unparsable file was moved to. */
    readonly keptAs: string,
    why: string,
  ) {
    super(`${path.basename(file)} is not valid JSON (${why}); kept as ${keptAs}`);
    this.name = "CorruptFileError";
  }
}

/**
 * Records of one JSONL file that `parse` accepts, oldest first; with a limit only the tail of the file
 * is read. A damaged line, a line that is not a JSON object and a record `parse` refuses are skipped.
 */
function readRecords<T>(file: string, parse: (raw: Record<string, unknown>) => T | undefined, limit?: number): T[] {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return [];
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    // With a limit, read about 4 KiB per wanted record (at least 64 KiB), never more than the file holds.
    const tail = Math.max(64 * 1024, (limit ?? 0) * 4096);
    let want = limit === undefined ? size : Math.min(size, tail);
    for (;;) {
      const buf = Buffer.alloc(want);
      fs.readSync(fd, buf, 0, want, size - want);
      let text = buf.toString("utf8");
      if (want < size) text = text.slice(text.indexOf("\n") + 1); // the first line of a tail read may be cut
      const out: T[] = [];
      for (const line of text.split("\n")) {
        const l = line.trim();
        if (!l) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(l);
        } catch {
          continue;
        }
        const rec = isRecord(raw) ? parse(raw) : undefined;
        if (rec !== undefined) out.push(rec);
      }
      if (limit === undefined || out.length >= limit || want >= size)
        return limit !== undefined && out.length > limit ? out.slice(-limit) : out;
      want = Math.min(size, want * 4);
    }
  } finally {
    fs.closeSync(fd);
  }
}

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
      if (errorCode(err) !== "EEXIST") return false;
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

  private dirChecked = false;

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.dirChecked) return;
    this.dirChecked = true;
    // A directory made earlier (or by another tool) with looser permissions holds prompt hashes and logs.
    try {
      if (fs.statSync(this.dir).mode & 0o077) fs.chmodSync(this.dir, 0o700);
    } catch {
      // Not ours to change; the files themselves are 0600.
    }
  }

  /**
   * Append one record. Once the file passes `maxBytes` it moves to `<name>.1` (replacing the older
   * one), so the log is bounded at about twice that size; `readJsonl` reads both.
   */
  appendJsonl(name: string, record: unknown, maxBytes = Number.POSITIVE_INFINITY): void {
    this.ensureDir();
    const file = this.file(name);
    try {
      if (fs.statSync(file).size >= maxBytes) fs.renameSync(file, `${file}.1`);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  /** A secret that never leaves this directory, so hashes written to logs cannot be matched across machines or guessed from a dictionary. */
  private salt(): string {
    this.ensureDir();
    const file = this.file("salt");
    try {
      const s = fs.readFileSync(file, "utf8").trim();
      if (s.length >= 16) return s;
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    const s = randomBytes(24).toString("hex");
    try {
      fs.writeFileSync(file, `${s}\n`, { mode: 0o600, flag: "wx" });
      return s;
    } catch {
      // Another process won the race: use its salt.
      return fs.readFileSync(file, "utf8").trim() || s;
    }
  }

  private saltCache: string | undefined;

  /** Stable per-install keyed digest of `text` (16 hex chars). */
  keyedHash(text: string): string {
    this.saltCache ??= this.salt();
    return createHash("sha256").update(this.saltCache).update("\0").update(text).digest("hex").slice(0, 16);
  }

  /**
   * The records of a JSONL file as `parse` reads them, oldest first, including the rotated `<name>.1`.
   * `parse` is given each line that is a JSON object and returns the record, or undefined to leave it
   * out: what comes back is what `parse` checked, never a cast. `limit` keeps the newest N and reads
   * only the end of the file.
   */
  readJsonl<T>(name: string, parse: (raw: Record<string, unknown>) => T | undefined, limit?: number): T[] {
    const files = [`${this.file(name)}.1`, this.file(name)];
    const out: T[] = [];
    for (const file of files) out.push(...readRecords(file, parse, limit));
    return limit !== undefined && out.length > limit ? out.slice(-limit) : out;
  }

  /**
   * The parsed document as it is (unchecked: the caller validates it), or undefined when there is
   * none. A file that is not valid JSON is moved to `<name>.corrupt` and reported with a
   * CorruptFileError: the next read starts clean, and what was in the file can still be recovered by hand.
   */
  readJson(name: string): unknown {
    const file = this.file(name);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (errorCode(err) === "ENOENT") return undefined;
      throw err;
    }
    try {
      const doc: unknown = JSON.parse(text);
      return doc;
    } catch (err) {
      const keptAs = `${file}.corrupt`;
      fs.renameSync(file, keptAs);
      throw new CorruptFileError(file, keptAs, errorMessage(err));
    }
  }

  /** `data` is typed as JSON so that a Map, a Set or a class instance (which `JSON.stringify` writes as `{}`) does not compile. */
  writeJson(name: string, data: Json): void {
    this.ensureDir();
    const file = this.file(name);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /**
   * Read-modify-write of a JSON document under a lock file, so two omp processes sharing the state
   * directory cannot overwrite each other's update with a stale in-memory copy. `fn` gets the document
   * as it is on disk now (unchecked) and returns the new one; `toJson` says how it is written. The lock is advisory and short-lived: one older than STALE_LOCK_MS (its
   * holder died) is taken over, and after LOCK_WAIT_MS the update goes ahead unlocked rather than
   * stall the session.
   */
  update<T>(name: string, fn: (current: unknown) => T, toJson: (next: T) => Json): T {
    this.ensureDir();
    const lock = `${this.file(name)}.lock`;
    const held = acquireLock(lock);
    try {
      const next = fn(this.readJson(name));
      this.writeJson(name, toJson(next));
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
