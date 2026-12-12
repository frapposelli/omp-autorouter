import { test } from "bun:test";
import { cellW, defined, lcg } from "./helpers.ts";
import * as assert from "node:assert/strict";
import { MAX_CRITERIA_CHARS, validateConfig, warningText } from "../src/domain/config.ts";
import { buildState } from "../src/domain/state.ts";
import { plainRows, renderRows } from "../src/view/report.ts";
import { modelsRows } from "../src/view/reports.ts";
import { clamp, clampIndex, percent } from "../src/domain/numbers.ts";
import { cells, clip, fitRow, graphemes, layoutRow, pad, seg, sliceCells, visible } from "../src/view/report.ts";
import { REDACT_MAX_CHARS, fitText, isRecord, redact, textCost } from "../src/domain/textutil.ts";

test("number helpers: clamp holds a value in range and min wins on an empty range; an index into nothing is 0", () => {
  assert.deepEqual([clamp(5, 0, 3), clamp(-2, 0, 3), clamp(2, 0, 3)], [3, 0, 2]);
  assert.equal(clamp(7, 4, 1), 4, "empty range: min wins");
  assert.deepEqual([clampIndex(9, 3), clampIndex(-1, 3), clampIndex(4, 0)], [2, 0, 0]);
  assert.deepEqual([percent(2, 3), percent(0, 5), percent(1, 0)], ["66.7%", "0.0%", "n/a"]);
});
// ── text / state ────────────────────────────────────────────────────────────
test("redact: secrets in the shapes they usually take never survive", () => {
  // [text, secret that must be gone]
  const leaks: Array<[string, string]> = [
    ["DB_PASSWORD=hunter2hunter2", "hunter2hunter2"],
    ["export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    ["OPENAI_API_KEY=not-an-sk-shaped-value-123", "not-an-sk-shaped"],
    ['{"password": "p4ss w0rd"}', "p4ss w0rd"],
    ['{"apiKey":"abcd1234efgh5678"}', "abcd1234efgh5678"],
    ['password="correct horse battery"', "correct horse battery"],
    ["password='single quoted pw'", "single quoted pw"],
    ["password=abcdef,ghijkl", "ghijkl"],
    ["pwd: x1", "x1"],
    ["clientSecret: s3cr3t-value", "s3cr3t-value"],
    ["token=abc123def456ghi789", "abc123def456ghi789"],
    ["SESSION_TOKENS=aaaabbbbccccdddd", "aaaabbbbccccdddd"],
    ["passphrase = open sesame", "open"],
    ["private_key: MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"],
    ["postgres://admin:s3cretpw@db.internal:5432/app", "s3cretpw"],
    ["https://user:tok%2Fen@example.com/repo.git", "tok%2Fen"],
    ["github_pat_11AAAAAAA0abcdefghijklmnop_qrstuv", "11AAAAAAA0abcdefghijklmnop"],
    ["glpat-abcdefghijklmnopqrst", "abcdefghijklmnopqrst"],
    ["sk_live_abcdefghijklmnop1234", "abcdefghijklmnop1234"],
    ["xap" + "p-1-A0123456789-abcdef", "A0123456789"],
    ["xo" + "xe-1-abcdefghijklmnop", "abcdefghijklmnop"],
    ["hf_abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwx"],
    [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U here",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
    ],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ['"authorization": "token ghx-plain-value-1"', "ghx-plain-value-1"],
    ["key sk-abcdefghijklmnopqrstuv and AKIAABCDEFGHIJKLMNOP ghp_abcdefghijklmnopqrstuvwxyz12", "abcdefghijklmnop"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretbody\n-----END RSA PRIVATE KEY-----", "MIIEsecretbody"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n(truncated, no end line)", "b3BlbnNzaC1rZXk"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBGpgpbody\n-----END PGP PRIVATE KEY BLOCK-----", "lQOYBGpgpbody"],
  ];
  for (const [text, secret] of leaks) {
    const out = redact(`before ${text} after`);
    assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)}: ${out}`);
    assert.ok(out.startsWith("before ") && out.includes("[redacted"), `not marked: ${out}`);
  }
  // text around and between two key blocks survives; both bodies go
  const two = redact(
    "a\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\nmiddle\n-----BEGIN EC PRIVATE KEY-----\nBBBB\n-----END EC PRIVATE KEY-----\nz",
  );
  assert.equal(two, "a\n[redacted:key]\nmiddle\n[redacted:key]\nz");
  // the name stays readable, only the value goes
  assert.equal(redact("DB_PASSWORD=hunter2hunter2"), "DB_PASSWORD=[redacted]");
  assert.equal(redact('{"apiKey":"abcd1234efgh5678","n":1}'), '{"apiKey":"[redacted]","n":1}');
  assert.equal(redact("postgres://admin:s3cretpw@db/app"), "postgres://admin:[redacted]@db/app");
});
test("redact: ordinary text that only looks similar is left alone", () => {
  const untouched = [
    "set max_tokens=4096 and maxTokens: 200000",
    "tokenizer: fast-bpe-tokenizer-v2",
    "function f(token: string, apiKey: string) {}",
    "the secretary: Jane Doe-Smithson",
    "requirePassword: true, password: null",
    "author: Fabio Rapposelli",
    "basic authentication is required for this endpoint",
    "see https://example.com:8443/path@v2 and http://localhost:8080/",
    "git@github.com:owner/repo.git",
    "rename the variable foo to bar in src/tokens.ts",
    "the PRIVATE KEY header was missing from the file",
    "password=",
    'token=""',
  ];
  for (const text of untouched) assert.equal(redact(text), text);
});
test("redact: hostile input stays linear", () => {
  // Thousands of unterminated key headers and long keyword-free runs: quadratic matchers take seconds here.
  const text = `${"-----BEGIN RSA PRIVATE KEY----- ".repeat(4000)}${"a".repeat(300_000)} ${"password".repeat(20_000)} ${"eyJ".repeat(50_000)}`;
  const started = performance.now();
  const out = redact(text);
  const ms = performance.now() - started;
  assert.equal(out, "[redacted:key]", "an unterminated key block is cut to the end");
  const noKey = text.replaceAll("PRIVATE KEY", "PUBLIC KEY");
  const started2 = performance.now();
  redact(noKey);
  assert.ok(
    ms < 1500 && performance.now() - started2 < 1500,
    `redact took ${Math.round(ms)}ms / ${Math.round(performance.now() - started2)}ms`,
  );
});
test("fitText respects JSON cost budget", () => {
  const t = `${'"quoted\\\n'.repeat(500)}`;
  for (const b of [10, 80, 300, 2000]) assert.ok(textCost(fitText(t, b)) <= b, `budget ${b}`);
});
test("buildState fits budget, drops duplicate current prompt, counts tools", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "first task: build the cache layer" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok".repeat(4000) }, { type: "toolCall" }, { type: "toolCall" }],
      },
    },
    { type: "message", message: { role: "toolResult", content: "x" } },
    { type: "custom", message: { role: "user", content: "ignored" } },
    { type: "message", message: { role: "user", content: "fix the race now" } },
  ];
  const s = buildState({ prompt: "fix the race now", branch, historyMessages: 6, stateChars: 3000 });
  assert.ok(JSON.stringify(s).length <= 3000, `size ${JSON.stringify(s).length}`);
  assert.equal(s.current_task, "fix the race now");
  assert.equal(s.original_task, "first task: build the cache layer");
  assert.equal(s.tool_count, 3);
  assert.ok(!s.recent_messages.some((m) => m.content === "fix the race now"));
  const big = buildState({ prompt: "y".repeat(50_000), branch, historyMessages: 6, stateChars: 1000 });
  assert.ok(JSON.stringify(big).length <= 1000);
});
test("very long text is scrubbed at its two ends; tier criteria are length-capped", () => {
  const key = "sk-abcdefghijklmnopqrstuvwxyz";
  const text = `${key} start ${"filler ".repeat(700_000)} end ${key}`;
  assert.ok(text.length > 4_000_000);
  const started = performance.now();
  const out = redact(text);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)}ms`);
  assert.ok(out.length <= REDACT_MAX_CHARS + 10);
  assert.ok(!out.includes(key), "secrets at either end are gone");
  assert.ok(out.startsWith("[redacted:key] start") && out.endsWith("end [redacted:key]"));
  assert.equal(redact("short text with sk-abcdefghijklmnopqrstuvwxyz"), "short text with [redacted:key]");
  const long = "x".repeat(5000);
  const { config, warnings } = validateConfig({
    tiers: [
      { name: "a", model: "auto", criteria: long },
      { name: "b", model: "auto", criteria: "short" },
    ],
  });
  assert.equal(config.tiers[0]?.criteria.length, MAX_CRITERIA_CHARS);
  assert.ok(warnings.some((w) => /criteria: 5000 characters, cut to 2000/.test(warningText(w))));
  assert.equal(config.tiers[1]?.criteria, "short");
});
test("display width: CJK and emoji take two cells, combining marks none, sequences are one glyph", () => {
  const cases: Array<[string, number]> = [
    ["plain ascii", 11],
    ["日本語", 6],
    ["한국어", 6],
    ["🔍", 2],
    ["a🔍b", 4],
    ["e\u0301", 1],
    ["👨‍👩‍👧", 2],
    ["🇯🇵", 2],
    ["❤️", 2],
    ["👍🏽", 2],
    ["◈ ▰▱ ❯ › ✦ ⚖ ⚙ ⬢ ● ○ ✓ ✗ ⊘ ↶ ⏎ ⎋ ⌫ ⌃ ─ │ █ ░", 44],
    ["ｱｲｳ", 3],
    ["Ａ", 2],
    ["a\u200bb", 2],
    ["", 0],
  ];
  for (const [text, want] of cases) {
    assert.equal(cells(text), want, JSON.stringify(text));
    assert.equal(cells(text), Bun.stringWidth(text), `agrees with the runtime's own width for ${JSON.stringify(text)}`);
  }
  assert.deepEqual(graphemes("a👨‍👩‍👧e\u0301日"), ["a", "👨‍👩‍👧", "e\u0301", "日"]);
  assert.equal(sliceCells("日本語テキスト", 5), "日本", "never splits a wide glyph");
  assert.equal(clip("日本語テキスト", 7), "日本語…");
  assert.equal(clip("short", 10), "short");
  assert.equal(clip("anything", 0), "");
  assert.equal(pad("日本", 6), "日本  ");
  assert.equal(visible("a\x1b[31mb\nc\td\x07"), "a [31mb c d ");
});
test("rows are cut to terminal cells, whatever mix of wide glyphs, emoji, combining marks and control characters they hold", () => {
  const rnd = lcg(4242);
  const alphabet = [
    "a",
    "b",
    " ",
    "日",
    "本",
    "語",
    "🔍",
    "👨‍👩‍👧",
    "é",
    "e\u0301",
    "🇯🇵",
    "❤️",
    "\n",
    "\t",
    "\x1b[31m",
    "\u0000",
    "—",
    "◈",
    "ｱ",
    "\u200b",
  ];
  const tag = { fg: (tok: string, s: string) => `<${tok}>${s}</>` };
  for (let n = 0; n < 400; n++) {
    const word = (k: number) => Array.from({ length: k }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
    const row = [
      seg(word(1 + Math.floor(rnd() * 12)), "accent"),
      seg(word(Math.floor(rnd() * 20))),
      { t: "─", c: "dim", fill: true },
    ];
    for (const width of [1, 2, 3, 7, 20, 41]) {
      const laid = layoutRow(row, width);
      const text = laid.map((s) => s.t).join("");
      assert.ok(
        Bun.stringWidth(text) <= width,
        `layoutRow ${JSON.stringify(text)} is ${Bun.stringWidth(text)} cells at width ${width}`,
      );
      assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(text), "no control character survives");
      const fitted = fitRow(row.slice(0, 2), width)
        .map((s) => s.t)
        .join("");
      assert.equal(Bun.stringWidth(fitted), width, `fitRow pads to exactly ${width}: ${JSON.stringify(fitted)}`);
      const painted = defined(renderRows([row], tag, width)[0], "a rendered row");
      assert.ok(cellW(painted) <= width, `renderRows ${JSON.stringify(painted)}`);
    }
  }
  // a multi-line excerpt stored in a report is one row, however it was written
  const excerptRow = [seg("  "), seg("line one\nline two\x1b[2Jline three")];
  const out = plainRows([excerptRow], 30);
  assert.equal(out.split("\n").length, 1);
  assert.ok(Bun.stringWidth(out) <= 30 && !out.includes("\x1b"));
  // columns built from user text align by cells
  const rows = modelsRows({
    pool: [
      { key: "日本/モデル-1", price: 0, efforts: "low", tiers: [] },
      { key: "plain/model", price: 3, efforts: "high", tiers: [] },
    ],
    totalAvailable: 2,
    filters: { include: [], exclude: [], maxCost: 0, latestOnly: true },
    tiers: [],
  });
  const dataRows = plainRows(rows, 100)
    .split("\n")
    .filter((l) => /^\s+[12]\s/.test(l));
  assert.equal(dataRows.length, 2);
  const startOfPrice = (row: string) => Bun.stringWidth(row.slice(0, row.search(/free|\$3/)));
  assert.equal(
    startOfPrice(defined(dataRows[0], "the first data row")),
    startOfPrice(defined(dataRows[1], "the second data row")),
    "the price column starts at the same cell in both rows, wide glyphs or not",
  );
});
test("isRecord: objects with properties are records; arrays, maps and sets are not", () => {
  assert.equal(isRecord({ a: 1 }), true);
  assert.equal(isRecord(Object.create(null)), true);
  for (const other of [null, 5, "x", [], new Map([["a", 1]]), new Set([1])]) assert.equal(isRecord(other), false);
});
