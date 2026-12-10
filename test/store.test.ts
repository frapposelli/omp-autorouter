import { test } from "bun:test";
import { useSandbox } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeUserConfig } from "../src/infra/configfile.ts";
import { Store } from "../src/infra/store.ts";
import { hash64, normalizeForHash } from "../src/domain/textutil.ts";

const box = useSandbox();

/** Parsers for Store.readJsonl in tests of the store itself. */
const asIs = (raw: Record<string, unknown>): Record<string, unknown> => raw;
const withI = (raw: Record<string, unknown>): { i: number } | undefined =>
  typeof raw.i === "number" ? { i: raw.i } : undefined;
test("store and config files: only a missing file is treated as missing; other failures surface", () => {
  const dir = fs.mkdtempSync(path.join(box.dir, "narrow-"));
  const store = new Store(dir);
  // The rotation target is a non-empty directory, so the rename fails: the append must not go ahead as if nothing happened.
  fs.writeFileSync(path.join(dir, "log.jsonl"), "x".repeat(64));
  fs.mkdirSync(path.join(dir, "log.jsonl.1", "occupied"), { recursive: true });
  assert.throws(() => store.appendJsonl("log.jsonl", { a: 1 }, 32));
  assert.equal(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8"), "x".repeat(64));
  // No file yet is still fine.
  store.appendJsonl("fresh.jsonl", { a: 1 }, 32);
  assert.deepEqual(store.readJsonl("fresh.jsonl", asIs), [{ a: 1 }]);
  // A config path that cannot be resolved (a symlink loop) is an error, not "a new file" written over the link.
  const loop = path.join(dir, "loop.json");
  fs.symlinkSync(loop, loop);
  assert.throws(() => writeUserConfig(loop, { enabled: false }), /ELOOP/);
  assert.ok(fs.lstatSync(loop).isSymbolicLink(), "the link was left alone");
});
test("store: log lines that are not objects are skipped, the log rotates, tail reads stay correct, prompt hashes are keyed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-store-"));
  fs.chmodSync(dir, 0o755);
  const store = new Store(dir);
  fs.writeFileSync(path.join(dir, "x.jsonl"), 'null\n7\n"s"\n[1]\n{"a":1}\nnot json\n{"a":2}\n');
  assert.deepEqual(store.readJsonl("x.jsonl", asIs), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(store.readJsonl("x.jsonl", asIs, 1), [{ a: 2 }]);
  store.appendJsonl("x.jsonl", { a: 3 });
  assert.equal(fs.statSync(dir).mode & 0o077, 0, "a state directory that was group/world readable is closed");
  // rotation: past maxBytes the file moves to .1; reading sees both, oldest first
  const log = new Store(path.join(dir, "log"));
  for (let i = 0; i < 40; i++) log.appendJsonl("d.jsonl", { i, pad: "x".repeat(100) }, 1500);
  assert.ok(fs.existsSync(path.join(dir, "log", "d.jsonl.1")), "rotated");
  assert.ok(
    fs.statSync(path.join(dir, "log", "d.jsonl")).size < 3000 &&
      fs.statSync(path.join(dir, "log", "d.jsonl.1")).size < 3000,
    "both files stay bounded",
  );
  const all = log.readJsonl("d.jsonl", withI).map((r) => r.i);
  assert.deepEqual(
    all,
    [...all].sort((a, b) => a - b),
    "oldest first across the two files",
  );
  assert.equal(all.at(-1), 39);
  assert.ok(all.length > 10 && all.length < 40, `older records beyond two files are gone (${all.length} kept)`);
  assert.deepEqual(
    log.readJsonl("d.jsonl", withI, 3).map((r) => r.i),
    [37, 38, 39],
  );
  // a tail read of a big file returns the same newest records as a full read, in order
  const big = new Store(path.join(dir, "big"));
  for (let i = 0; i < 3000; i++) big.appendJsonl("b.jsonl", { i, pad: "y".repeat(300 + (i % 7)) });
  assert.deepEqual(
    big.readJsonl("b.jsonl", withI, 7).map((r) => r.i),
    [2993, 2994, 2995, 2996, 2997, 2998, 2999],
  );
  assert.equal(big.readJsonl("b.jsonl", asIs, 100_000).length, 3000, "a limit larger than the file reads it all");
  // keyed hashes: stable here, different elsewhere, not the plain digest
  const other = new Store(path.join(dir, "other"));
  const h = store.keyedHash("rename foo to bar");
  assert.equal(store.keyedHash("rename foo to bar"), h);
  assert.equal(new Store(dir).keyedHash("rename foo to bar"), h, "persisted salt");
  assert.notEqual(other.keyedHash("rename foo to bar"), h);
  assert.notEqual(h, hash64(normalizeForHash("rename foo to bar")), "not the unsalted digest a dictionary could match");
  assert.equal(fs.statSync(path.join(dir, "salt")).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("store.update: serialises writers across processes; a stale lock is taken over, a held one is waited for then bypassed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-lock-"));
  const script = path.join(dir, "bump.ts");
  fs.writeFileSync(
    script,
    `import { Store } from ${JSON.stringify(new URL("../src/infra/store.ts", import.meta.url).pathname)};\nconst s = new Store(process.argv[2]);\nfor (let i = 0; i < 40; i++) s.update("counter.json", (c) => ({ n: ((c as { n?: number } | undefined)?.n ?? 0) + 1 }), (c) => c);\n`,
  );
  const exits = [0, 1, 2].map(() => {
    const { promise, resolve } = Promise.withResolvers<number | null>();
    spawn(process.execPath, [script, dir], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "ignore" }).on(
      "exit",
      resolve,
    );
    return promise;
  });
  assert.deepEqual(await Promise.all(exits), [0, 0, 0]);
  const store = new Store(dir);
  assert.deepEqual(store.readJson("counter.json"), { n: 120 }, "no increment was lost");
  assert.equal(fs.existsSync(path.join(dir, "counter.json.lock")), false);
  // a lock left by a dead process (old mtime) is taken over and removed
  const lock = path.join(dir, "counter.json.lock");
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.deepEqual(
    store.update(
      "counter.json",
      (c) => ({ n: (c as { n: number }).n + 1 }),
      (c) => c,
    ),
    { n: 121 },
  );
  assert.equal(fs.existsSync(lock), false);
  // a live foreign lock: the update still completes (bounded wait) and does not remove a lock it does not hold
  fs.writeFileSync(lock, "");
  const started = Date.now();
  assert.deepEqual(
    store.update(
      "counter.json",
      (c) => ({ n: (c as { n: number }).n + 1 }),
      (c) => c,
    ),
    { n: 122 },
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 300 && waited < 3000, `waited ${waited}ms`);
  assert.equal(fs.existsSync(lock), true);
  // an update that throws leaves the document and releases the lock
  fs.unlinkSync(lock);
  assert.throws(
    () =>
      store.update(
        "counter.json",
        () => {
          throw new Error("boom");
        },
        () => null,
      ),
    /boom/,
  );
  assert.deepEqual(store.readJson("counter.json"), { n: 122 });
  assert.equal(fs.existsSync(lock), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
