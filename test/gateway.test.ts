import { test } from "bun:test";
import { useSandbox } from "./helpers.ts";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GatewayUnavailableError } from "../src/domain/transport.ts";
import { MAX_LINE_BYTES, StdioGateway, encodeLine } from "../src/infra/gateway.ts";

const box = useSandbox();

/** A fake `omp auth-gateway stdio`: echoes requests, with behaviours selected by `body.model`. */
function fakeGatewayScript(name: string): string {
  const script = path.join(box.dir, name);
  fs.writeFileSync(
    script,
    `import { createInterface } from "node:readline/promises";
console.log(JSON.stringify({ ready: true }));
// SIGTERM is slow: the old child outlives close() by 300 ms, as a gateway finishing in-flight work would.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const r = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const model = r.body?.model;
    if (model === "huge") { process.stdout.write("x".repeat(${MAX_LINE_BYTES} + 1000) + "\\n"); continue; }
    const delay = model === "slow600" ? 600 : 0;
    setTimeout(() => process.stdout.write(JSON.stringify({ id: r.id, status: 200, body: { echo: model, pid: process.pid } }) + "\\n"), delay);
  }
});
void createInterface;
`,
  );
  return script;
}
test("StdioGateway speaks the JSON-lines protocol, multiplexes ids, restarts after exit", async () => {
  const script = path.join(box.dir, "fake-gateway.ts");
  fs.writeFileSync(
    script,
    `import { createInterface } from "node:readline";
console.log(JSON.stringify({ ready: true, version: "test" }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const r = JSON.parse(l);
  if (r.body?.model === "die") process.exit(3);
  const delay = r.body?.model === "slow" ? 50 : 0;
  setTimeout(() => console.log(JSON.stringify({ id: r.id, status: 200, body: { echo: r.body?.model ?? r.method, pid: process.pid } })), delay);
});`,
  );
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, script]);
  try {
    const [slow, fast] = await Promise.all([
      gw.request("/v1/systemone", { model: "slow" }, { timeoutMs: 5000 }),
      gw.request("/v1/systemone", { model: "fast" }, { timeoutMs: 5000 }),
    ]);
    assert.deepEqual([(slow.body as { echo: string }).echo, (fast.body as { echo: string }).echo], ["slow", "fast"]);
    assert.equal(
      ((await gw.request("/v1/models", undefined, { timeoutMs: 5000 })).body as { echo: string }).echo,
      "GET",
    );
    const firstPid = (fast.body as { pid: number }).pid;
    await assert.rejects(
      gw.request("/v1/systemone", { model: "die" }, { timeoutMs: 5000 }),
      (e: unknown) => e instanceof GatewayUnavailableError,
    );
    const again = await gw.request("/v1/systemone", { model: "fast" }, { timeoutMs: 5000 });
    assert.notEqual((again.body as { pid: number }).pid, firstPid, "respawned");
    await assert.rejects(gw.request("/v1/systemone", { model: "slow" }, { timeoutMs: 5 }), "per-request timeout");
  } finally {
    gw.close();
  }
  await assert.rejects(
    new StdioGateway(["/nonexistent/omp", "auth-gateway", "stdio"]).request("/v1/models", undefined, {
      timeoutMs: 2000,
    }),
    (e: unknown) => e instanceof GatewayUnavailableError,
  );
});
test("StdioGateway: a restart is not failed by the previous child's late exit", async () => {
  const gw = new StdioGateway([
    "/usr/bin/env",
    "BUN_BE_BUN=1",
    process.execPath,
    fakeGatewayScript("restart-gateway.ts"),
  ]);
  const first = (await gw.request("/v1/systemone", { model: "a" }, { timeoutMs: 5000 })).body as { pid: number };
  gw.close(); // child 1 now takes 300 ms to die
  const started = Date.now();
  const second = (await gw.request("/v1/systemone", { model: "slow600" }, { timeoutMs: 5000 })).body as {
    pid: number;
    echo: string;
  };
  assert.ok(Date.now() - started >= 550, "the request really was still in flight when the old child exited");
  assert.equal(second.echo, "slow600");
  assert.notEqual(second.pid, first.pid);
  gw.close();
});
test("StdioGateway: one JSON document per line, whatever the text holds; oversized lines drop the child", async () => {
  // U+2028/U+2029 are legal inside JSON strings but split lines in readline-style readers.
  const encoded = encodeLine({ id: 1, body: { model: "a\u2028b\u2029c\r\nd" } });
  assert.equal(encoded.split("\n").length, 2, "exactly one newline, at the end");
  assert.ok(!/[\u2028\u2029]/.test(encoded));
  assert.deepEqual(JSON.parse(encoded), { id: 1, body: { model: "a\u2028b\u2029c\r\nd" } });
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, fakeGatewayScript("line-gateway.ts")]);
  const out = (await gw.request("/v1/systemone", { model: "a\u2028b\u2029c" }, { timeoutMs: 5000 })).body as {
    echo: string;
  };
  assert.equal(out.echo, "a\u2028b\u2029c", "a prompt containing U+2028 round-trips (the reply is read by \\n only)");
  await assert.rejects(
    gw.request("/v1/systemone", { model: "huge" }, { timeoutMs: 8000 }),
    (e: unknown) => e instanceof GatewayUnavailableError && /oversized line/.test(e.message),
  );
  const after = (await gw.request("/v1/systemone", { model: "again" }, { timeoutMs: 5000 })).body as { echo: string };
  assert.equal(after.echo, "again", "a fresh child serves the next request");
  gw.close();
});
test("StdioGateway: startup counts against the request deadline", async () => {
  const script = path.join(box.dir, "mute-gateway.ts");
  fs.writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const gw = new StdioGateway(["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, script]);
  const t = Date.now();
  await assert.rejects(
    gw.request("/v1/systemone", { model: "x" }, { timeoutMs: 300 }),
    (e: unknown) => e instanceof GatewayUnavailableError && /not ready within 300ms/.test(e.message),
  );
  assert.ok(Date.now() - t < 2000, "did not wait for the host budget");
  gw.close();
});
test("BUN_BE_BUN does not leak into the gateway child", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-env-"));
  const script = path.join(dir, "gateway.sh");
  // The child reports what it sees. A shell script, so nothing re-injects the variable the way a Bun child would need.
  fs.writeFileSync(
    script,
    `#!/bin/sh
echo '{"ready":true}'
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\\([0-9]*\\).*/\\1/')
  printf '{"id":%s,"status":200,"body":{"bun":"%s"}}\\n' "$id" "\${BUN_BE_BUN-unset}"
done
`,
    { mode: 0o755 },
  );
  const gw = new StdioGateway([script], { ...process.env, BUN_BE_BUN: "1" });
  const out = (await gw.request("/v1/models", undefined, { timeoutMs: 5000 })).body as { bun: string };
  assert.equal(
    out.bun,
    "unset",
    "the child must not inherit BUN_BE_BUN (it would turn the omp binary into the Bun CLI)",
  );
  gw.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
