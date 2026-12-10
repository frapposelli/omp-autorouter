import { test } from "bun:test";
import { LOGGED_DECISION, LOGGED_OUTCOME } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { REASON_CODES, formatCandidate, parseCandidate, parseReason } from "../src/domain/codes.ts";
import { parseCorpusItem, parseLogRecord } from "../src/domain/records.ts";

test("log codes: reasons and candidates read back as what was written; an unknown reason is shown as it is", () => {
  for (const code of REASON_CODES) assert.equal(parseReason(code).code, code);
  assert.deepEqual(parseReason("uncertain:keep"), { code: "uncertain:keep", detail: "", kind: "uncertain" });
  assert.deepEqual(parseReason("unavailable:timeout"), { code: "unavailable", detail: "timeout", kind: "failed" });
  assert.deepEqual(parseReason("unresolved:@smol (context), auto (no fit)"), {
    code: "unresolved",
    detail: "@smol (context), auto (no fit)",
    kind: "failed",
  });
  assert.deepEqual(
    parseReason("setModel_failed:401: no credential"),
    { code: "setModel_failed", detail: "401: no credential", kind: "failed" },
    "the detail keeps its own colons",
  );
  // Not a code of this version: never mistaken for a failure, or for an unsure classifier.
  for (const other of ["uncertain:teleport", "classified:extra", "unavailable_soon", ""])
    assert.deepEqual(parseReason(other), { code: "unknown", detail: other, kind: "routed" });

  const candidates = [
    { spec: "auto" },
    { spec: "@smol", rejected: "context" as const },
    { spec: "local/qwen", rejected: "no image input" as const },
    { spec: "cloud/mid (preview)", rejected: "circuit open" as const },
    { spec: "cloud/mid (preview)" },
  ];
  assert.deepEqual(candidates.map(formatCandidate), [
    "auto",
    "@smol (context)",
    "local/qwen (no image input)",
    "cloud/mid (preview) (circuit open)",
    "cloud/mid (preview)",
  ]);
  for (const c of candidates) assert.deepEqual(parseCandidate(formatCandidate(c)), c);
});
test("log reading: a record is what its parser checked; a line that does not fit is left out", () => {
  // What is written is read back the same (undefined optional fields are not written).
  const written = (r: unknown): unknown => JSON.parse(JSON.stringify(r));
  assert.deepEqual(written(parseLogRecord(LOGGED_DECISION)), LOGGED_DECISION);
  assert.deepEqual(written(parseLogRecord(LOGGED_OUTCOME)), LOGGED_OUTCOME);
  const full = {
    ...LOGGED_DECISION,
    excerpt: "rename foo",
    tried: ["@smol (context)", "auto"],
    thinking: "high",
    dryRun: true,
    wouldSwitch: false,
    circuit: ["cloud/mid-2"],
  };
  assert.deepEqual(written(parseLogRecord(full)), full);
  assert.deepEqual(written(parseLogRecord({ ...LOGGED_OUTCOME, note: "a→b" })), { ...LOGGED_OUTCOME, note: "a→b" });

  // The earliest builds wrote neither evaluatorModel nor contextTokens.
  const { evaluatorModel: _m, contextTokens: _c, ...early } = LOGGED_DECISION;
  const old = parseLogRecord(early);
  assert.deepEqual(
    [old?.kind === "decision" && old.evaluatorModel, old?.kind === "decision" && old.contextTokens],
    [null, 0],
  );

  // A reason this version does not know is kept (the reports show it as it is); an optional field
  // that does not fit is dropped and the record kept.
  const foreign = parseLogRecord({
    ...LOGGED_DECISION,
    reason: "teleported",
    tried: "auto",
    thinking: 5,
    circuit: [1],
  });
  assert.deepEqual(written(foreign), { ...LOGGED_DECISION, reason: "teleported" });

  const { gates: _g, ...noGates } = LOGGED_DECISION;
  for (const bad of [
    { ...LOGGED_DECISION, v: 2 },
    { ...LOGGED_DECISION, kind: "note" },
    { ...LOGGED_DECISION, id: "" },
    { ...LOGGED_DECISION, ts: "1700000000000" },
    { ...LOGGED_DECISION, confidence: "high" },
    { ...LOGGED_DECISION, bias: { simple: "0" } },
    { ...LOGGED_DECISION, probabilities: [0.9] },
    { ...LOGGED_DECISION, action: "jump" },
    { ...LOGGED_DECISION, reason: 5 },
    { ...LOGGED_DECISION, evaluator: "oracle" },
    noGates,
    { ...LOGGED_OUTCOME, reward: null },
    { ...LOGGED_OUTCOME, source: "teleport" },
    { ...LOGGED_OUTCOME, tier: 5 },
    {},
  ])
    assert.equal(parseLogRecord(bad), undefined, JSON.stringify(bad).slice(0, 80));

  assert.deepEqual(parseCorpusItem({ prompt: "fix it", expected: "simple", tags: ["a"] }), {
    prompt: "fix it",
    expected: "simple",
    tags: ["a"],
  });
  assert.deepEqual(written(parseCorpusItem({ prompt: "fix it", expected: 5, tags: "a" })), { prompt: "fix it" });
  for (const bad of [{ prompt: "" }, { prompt: "  " }, { prompt: 5 }, { expected: "simple" }])
    assert.equal(parseCorpusItem(bad), undefined);
});
