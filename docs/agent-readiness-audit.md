# Agent-readiness audit

Phase 1 of the "safe for agents to ship into" work. Read-only: nothing in the repository was changed except this file.
Audited at `v0.3.0` (32 commits, clean tree). Line numbers refer to that commit.

Measurements were taken on a scratch copy outside the repository (see [Appendix](#appendix-how-the-numbers-were-produced)).

## Headline findings

1. **No type checker has ever run on this code.** There is no `tsconfig.json`, no TypeScript dependency, and CI runs
   `bun test/run.ts` without installing anything; Bun erases types without checking them. Against omp 19.4.10's
   published types the code has **27 `strict` errors** (14 in sources, 13 in the test file).
2. **One of those errors is a shipped bug.** `before_subagent_spawn` delivers `agent: string`; `subagentModel`
   (`index.ts:695-700`) reads `event.agent?.name`, which is always `undefined` on a string. Per the host types,
   `routing.routeSubagents.byAgentName` can never match (`byRole` still works). The tests pass because the hand-written
   host mock passes `{ agent: { name } }` (`test/run.ts:609`) behind an `as unknown as ExtensionAPI` cast. Not
   reproduced at runtime; derived from `extensibility/extensions/types.d.ts:1144-1147`.
3. **The working tree is the live install.** omp loads `~/.omp/agent/extensions/autorouter/index.ts` directly, with
   no build. An agent editing this checkout is editing the extension that routes the user's (and its own) next prompt.
   The local decision log's latest entry was written during this audit session.
4. **Layer 2 is one job.** No linter, no formatter, no type check, no dependency rule. The only architectural check is
   a line-based regex inside the test file (`test/run.ts:2335`) and it misses multi-line imports.
5. **The codebase teaches by convention, and the conventions are inconsistent.** Eleven hardening commits (v0.2.0 →
   v0.3.0) each fixed a class of bug by hand at every site; none left a check behind. The patterns they introduced
   (`Object.hasOwn` guards, cell-width helpers, text sanitisers, narrow `catch`) coexist with unfixed sites that use
   the old pattern, so an agent cannot tell which one is the rule.

## 1. Stack and existing guardrails

| Area | State |
|---|---|
| Language | TypeScript (ESM, `.ts` extension imports), one `.tsx` file. 6,046 source lines in 20 root-level files; 2,703 test lines in one file. |
| Runtime | Bun 1.4.5, embedded in the omp binary (omp 19.4.11 here). `bun` itself is not on `PATH` on this machine, so the `test` script (`bun test/run.ts`) fails locally; `BUN_BE_BUN=1 omp test/run.ts` works. |
| Host | omp extension API: `@oh-my-pi/pi-coding-agent` (types only), `@oh-my-pi/pi-tui` (JSX runtime, `configview.tsx` only). Declared as optional `"*"` peer dependencies; never installed. |
| Build | None. omp loads `index.ts` from the clone. |
| Type checker | **None.** No `tsconfig.json`. |
| Linter / formatter | **None.** 105 source lines exceed 160 columns, 13 exceed 240 (longest 316, `evaluator.ts`). |
| Tests | Custom runner in `test/run.ts` (`node:assert`, an array of 111 closures, `run()` at the bottom). No per-test filter, no isolation, no watch. 111 pass, 0 fail, 6.5 s. |
| CI | `.github/workflows/test.yml`: one job, `bun test/run.ts`, on push to `master`, `v*` tags and PRs. Actions pinned by commit, Bun pinned to 1.4.5, `contents: read`. No install step. |
| Git hooks | None (samples only). |
| Architecture checks | One test: "host constraint: the only top-level imports of omp's own packages are type-only" (`test/run.ts:2335`). |
| Agent prose | No `AGENTS.md`, `CLAUDE.md`, rules or skills in the repository. The only auto-loaded context file is the machine-level `~/.omp/agent/AGENTS.md`, which describes the local inference stack and says nothing about this code. |
| Suppressions | 0 `@ts-ignore` / `@ts-expect-error` / lint-disable comments. 0 `TODO` / `FIXME` / `HACK`. 0 `any`. |

Type-check baseline against the host's real types (`strict`, `verbatimModuleSyntax`, `skipLibCheck`):

| Flag set | Errors | Notes |
|---|---:|---|
| `strict` | 27 | 14 sources, 13 tests |
| + `noUnusedLocals` | 31 | `configui.ts:551` `last`; `reports.ts:6` `padLeft`; `test/run.ts` `getPath`, `strip` |
| + `noImplicitReturns` | 28 | `configui.ts:558` |
| + `exactOptionalPropertyTypes` | 68 | |
| + `noPropertyAccessFromIndexSignature` | 250 | mostly style; low value here |
| + `noUncheckedIndexedAccess` | 277 | 165 tests, 37 `configui.ts`, 27 `index.ts`, 17 `policy.ts` |

The 14 source errors, by cause:

| Cause | Sites | Consequence |
|---|---|---|
| Local `CatalogModel` / `ModelFacade` do not match host `Model<Api>` / `ExtensionModelQuery` (`contextWindow: number \| null`) | `index.ts:334, 684, 688, 706, 727, 875, 876, 1041` | The "fields of omp's `Model` the router reads" mirror (`types.ts:4`, `models.ts:10`) has drifted. Current code happens to treat `null` like `undefined`. |
| `pi.setModel(target)` given a `CatalogModel` | `index.ts:409` | Works only because the object is really the host's; the type says otherwise. |
| `pi.setThinkingLevel("auto")` | `index.ts:416` | Host `ThinkingLevel` has no `"auto"`; a tier configured with `thinking: "auto"` passes a level the host does not declare. Unverified at runtime. |
| `before_subagent_spawn` event shape | `index.ts:1329` | Headline finding 2. |
| `ctx.ui.custom` factory returns `unknown` | `index.ts:891` | `configNode` is typed `unknown` (`index.ts:70`). |
| Preset table shape | `index.ts:1230` | Deep import of a host-internal module. |
| `repairSections(c, …)` | `config.ts:312` | Internal. |

Test-file errors include two `new SystemOneClient({ env: … })` calls (`test/run.ts:621, 632`) passing an option that
no longer exists.

## 2. Nuance traps

APIs that need judgment to use correctly. "Sites" counts source files only unless stated.

| Trap | Sites | Where | Justified? |
|---|---:|---|---|
| `catch` that discards the error | 22 of 55 | `store.ts` ×7, `index.ts` ×9, `gateway.ts` ×3, `config.ts` ×3 | Mixed. See below. |
| Type assertions (`as X`) | 57 | `index.ts` 26, `config.ts` 11, `store.ts` 5, `configui.ts` 5 | 27 are `(err as Error)`; 4 `as T` make unvalidated JSON look typed. |
| Unvalidated records from disk | 6 | `store.readJsonl<T>` call sites, `index.ts:479, 660, 1065, 1096, 1108, 1126` | No. `readRecords` checks "is an object" (`store.ts:31`), then callers read `.id.includes`, `.reason.startsWith`, `.ts`. The `v: 1` field of log records is never checked. |
| Records keyed by file-supplied names | 11 `Object.hasOwn` guards + `setOwn` + `isReservedName` | `config.ts` ×4, `index.ts` ×4, `learning.ts` ×3, `backtest.ts:37-44` | The guards are correct; the pattern is not. Unguarded reads of the same tables remain (`index.ts:678`, `reports.ts:135, 322-323, 340, 471-474`, `backtest.ts:211, 232`) and are safe only because of validation elsewhere. |
| String `.length` / `.padEnd` / `.padStart` / `.slice` used as terminal width | 14 pad calls + 4 `.length` widths + 1 slice | `reports.ts` (11 pad calls; `.length` widths at `:29, 254, 319, 397`; `.slice` at `:169`), `configui.ts:421`, `learning.ts` ×2 | No. `report.ts:44-101` exists because a cell is not a character. Some of these sites only ever see ASCII and are harmless, but nothing at the call says which. |
| Regex built from user input | 3 | `index.ts:198` (skip patterns), `config.ts:406`, `models.ts:58` | Bounded by a 4,000-char input cap (`index.ts:211`) and a regex-on-regex heuristic for nested repetition (`config.ts:266`). `models.ts:58` recompiles the glob on every `matchesAny` call. |
| Synchronous filesystem I/O on the host's event loop | 25 | `store.ts` ×19, `config.ts` ×6 | Chosen for atomicity. `/router explain`, `backtest` and `learn rebuild` read and parse the whole log (up to 2 × `logging.maxBytes`, 20 MB default) synchronously. |
| Blocking sleep | 1 | `store.ts:67` `Atomics.wait` in the lock loop (≤ 400 ms) | Documented (`store.ts:164-170`). Runs on every reward. |
| Raw timers | 1 | `index.ts:155` shutdown race against a 1.5 s timer | Yes: the host's 2 s shutdown budget. |
| Real-time sleeps in tests | 10 | `tick(15)` and `setTimeout(r, 20)` in `test/run.ts` | No: they exist because the clock is not injectable end to end. |
| Ambient globals | `Date.now` ×14, `Math.random` ×4, `process.env` ×4, `configPath()` ×8 in `index.ts` | `index.ts`, `store.ts`, `config.ts`, `gateway.ts` | `breaker.ts` and `evaluator.ts` accept a clock; `Autorouter` never passes one. 42 test sites rewrite the one shared config file (found through `process.env`) or mutate the environment. |
| Fire-and-forget promises | 3 | `index.ts:631` (tracked), `configui.ts:383` (untracked), `gateway.ts:53` | First is correct. Nothing detects a new one. |
| I/O started from a render path | 1 | `configui.ts:370`: `render` → `rightRows` → `itemsFor` → `loadJudges()` | Guarded by three flags and a comment. |
| Positional optional parameters | `resolveTier` (7 params), `select` (5) | `undefined` fillers at `index.ts:334, 688, 706`; dummy `Math.random` at `index.ts:493, 1039`, `backtest.ts:79` | No. |
| Deep imports into host internals | 2 + `pi.pi?.settings` | `index.ts:1225, 1230, 1234` | Needed for the status-line weave; untyped and untested against the real registry. |
| Cross-process lock protocol | 1 | `store.ts:44-69, 171-188` | Stale-lock takeover plus "after 400 ms the update goes ahead unlocked". Lost updates are possible by design. |

Discarded errors, classified:

- **Boundary guards that must not throw into the host** (justified): `index.ts:293, 1175`, `gateway.ts:53, 62, 78`,
  `store.ts:32, 63, 183`.
- **Two silent blocks among ten**: `index.ts:1340` (`auto_retry_start`) and `:1354` (`agent_end`) are
  `catch {}`. The other eight `try` blocks in `registerAutorouter` report through `pi.logger` or the UI. A failure in outcome
  recording or breaker bookkeeping disappears.
- **Swallow-all labelled as one case**: `store.ts:101` ("No file yet") also swallows a failed rotation rename;
  `store.ts:114` ("Created below") and `config.ts:473` ("New file") swallow every error. The correct pattern
  (`code === "ENOENT"`, else rethrow) is used at `store.ts:13, 149`, `config.ts:457`.
- **Degradation that hides breakage**: `index.ts:889` `loadView().catch(() => undefined)` and `:906`. Any error in
  `configview.tsx`, including a syntax error, silently turns the editor into the keys-only fallback. No test loads
  `configview.tsx`.
- **Silent data reset**: `store.readJson` returns `undefined` for a `SyntaxError` (`store.ts:151`), so a corrupt
  `learning.json` parses as empty and the next reward overwrites it. The "learning state unreadable" warning in
  `reload()` (`index.ts:165`) cannot fire for corrupt JSON.

## 3. Copyable anti-patterns

High counts already read as convention.

| Pattern | Count | Where | What it should be |
|---|---:|---|---|
| `(err as Error)?.message ?? err` and variants | 27 | `index.ts` 21, `configui.ts` 3, `config.ts` 2, `gateway.ts` 1 | One `errorMessage(e: unknown)` |
| Hand-written `try { … } catch (err) { pi.logger?.error?.(…) }` per host handler | 10 | `index.ts:1287-1383` | One guarded registration wrapper |
| Inline `Math.max(lo, Math.min(hi, x))` | 26 | all view and config code | One `clamp`; two already exist with different signatures (`learning.ts:145`, `configfsm.ts:138`) |
| Reason codes tested by string prefix | 10 | `reports.ts` ×7, `statusview.ts` ×2, `index.ts:455` | Discriminated union; `Selection.reason` is typed (`policy.ts:19`) but `DecisionRecord.reason` is `string` |
| Structure flattened to a string, then parsed back | 3 | `tried` entries: `models.ts:208-222` formats `"spec (circuit open)"`, `reports.ts:486-488` regex-parses it. Outcome `source`: `"judge_" + verdict`, `learning.ts:108-109` `slice(6)`, with `"adequate"` renamed `"ok"` in between (`index.ts:651`, `learning.ts:132`). Config warnings: control flow by regex over warning prose (`FATAL_CONFIG_WARNING`, `index.ts:89, 774`) and by prefix (`index.ts:779`) | Typed values; format at the view |
| Thinking-level list maintained by hand | 6 | `types.ts:12`, `config.ts:198`, `configui.ts:49, 50`, `models.ts:231`, `index.ts:1157` | One `as const` tuple |
| `cfg.models.clampThinking ? effectiveThinking(t.thinking, m) : t.thinking` | 5 | `index.ts:338, 414, 689, 1056`, `configui.ts:517` | One function |
| Default value repeated as a literal in `validateConfig` | about 15 literals vs 10 `d.…` references (by regex) | `config.ts:328-447` | Always `d.…` |
| Control-character sanitiser | 3, three different ranges | `textutil.ts:99` (includes bidi and zero-width), `report.ts:109`, `configfsm.ts:133` | One |
| "free / $N" price cell | 4 | `reports.ts:35, 86`, `configui.ts:421, 518` | One |
| Tier rank lookup `Math.max(0, tiers.findIndex(…))` | 3 | `index.ts:452, 667, 1073` | One |
| Tier tone closure | 3 | `reports.ts:128, 165, 458` | One |
| Signed number formatting inline | 3 | `reports.ts:266, 288, 505` | `signed()` exists (`report.ts:31`) |
| File mode literals `0o600` / `0o700` at each write | 9 | `store.ts` ×7, `config.ts` ×2 | One private-write helper |
| Tier-name rule | 2, different | `config.ts:338` (≤ 32 chars, case-sensitive duplicates) vs `config.ts:574-581` (≤ 24, case-insensitive) | One. A name valid in the file can be invalid in the editor. |
| Confidence meter | 2 | `statusbar.ts:49` honours the ASCII symbol preset; `report.ts:35` hardcodes `▰▱` | One. Reports ignore the ASCII preset. |
| Breaker status shape | 2 | `breaker.ts:15` `CircuitStatus`, `reports.ts:189` `BreakerView` | One |
| `pct`, reward-sum-by-id | 2 each | `backtest.ts:196` / `reports.ts:297`; `backtest.ts:47` / `index.ts:1067` | One each |
| Two renderers for the same report | 2 | Markdown in `backtest.ts:200-236`, rows in `reports.ts:299-360` | Rendering belongs in the view |

Dead or misleading code an agent would extend:

- `formatLearning` (`learning.ts:167`): exported, zero callers.
- `Backend = "omp"` (`types.ts:10`) and the `omp*` names in `evaluator.ts` (`ompBackoffUntil`, `ompAnswered`,
  "Omp backend only"): residue of a multi-backend design. A one-member union invites a second member.
- 27 exports never imported by another module; 14 more (not counting the two entry points) are referenced outside
  their own file only by tests, for example `renderStatusRows`, `renderStatusPlain` and `escapesToClose`.
- Orphaned doc comments: `index.ts:1145` and `config.ts:291` each describe a function that is not the one below.
- `index.ts:580`: the warn-once key includes `Date.now()`, so it is never "once" and the set grows per circuit open.
- `evaluator.ts:29`, `state.ts:63`: "mirrors claude-autorouter's …" points at code that is not in this repository.

## 4. Boundaries

Intended layering, reconstructed from 15 "Pure module" header comments and the import graph:

```mermaid
flowchart TD
  host["host wiring: index.ts, configview.tsx"]
  view["view: report, reports, statusbar, statusview, configfsm, configui"]
  infra["infrastructure: store (fs), gateway (child process), config file I/O"]
  domain["domain: types, textutil, policy, learning, breaker, state, models, backtest, evaluator"]
  omp["@oh-my-pi/*"]
  host --> view
  host --> infra
  host --> domain
  host --> omp
  view --> domain
  infra --> domain
```

Nothing in the layout expresses this: all 20 files sit in the repository root next to `package.json`, and "pure" is
used for four different meanings (no I/O; no host imports; I/O through `node:` modules only, as in `store.ts:2` and
`config.ts:2`; dependencies injected).

| Violation | Where | Enforced? |
|---|---|---|
| Generic row library depends on the status chip and re-exports from it | `report.ts:6-9` → `statusbar.ts` | No |
| View computes statistics from a domain module; domain module renders Markdown | `reports.ts:4` → `backtest.ts`; `backtest.ts:200-236` | No |
| Import cycle | `configfsm.ts:14` ⇄ `configui.ts:8-9` (`UiChange`) | No |
| "Pure" modules load `node:fs` / `node:os` at runtime through `config.ts` | `learning.ts:6` (`isReservedName`), `configfsm.ts:12` (`MAX_CRITERIA_CHARS`), `evaluator.ts:6`, `configui.ts:7` | No |
| `config.ts` mixes schema, defaults and validation with file and environment I/O | `config.ts:210-220, 452-505` | No |
| "Pure" evaluator loads `node:child_process` through a value import | `evaluator.ts:8` → `gateway.ts` | No |
| Host boundary mirrored by hand instead of typed against the host | `ModelRef`, `CatalogModel`, `ModelFacade`, `BranchEntryLike`, `ChipTheme`, `PresetLayout`, `SettingHandle`, `ViewModule` | No (finding 1) |
| Static value imports of `@oh-my-pi/*` outside `configview.tsx` | none today | Partly: the regex test checks one line at a time, so `import {⏎ x ⏎} from "@oh-my-pi/…"` passes |
| Deep imports of host internals | `index.ts:1225, 1230` | No |
| Composition root is also the application | `index.ts`: 1,385 lines, one class of about 1,035 lines and 50 methods covering routing, outcome tracking, learning persistence, config editing with undo, all 17 commands, backtest orchestration, and host registration. Touched by 16 of 32 commits. | No |

## 5. Justification comments

Comments an agent would cite as permission. 593 comment lines in total (about 10% of source lines); most are
legitimate invariants. These are the ones that excuse a shortcut or stand in for a check:

| Comment | Where | What it excuses |
|---|---|---|
| "Session persistence is best-effort; the JSONL log is authoritative." | `index.ts:433` | Empty `catch` |
| "The status-line weave is cosmetic; the router and /router must register regardless." | `index.ts:1264` | Catch-all around untyped host internals |
| "Without the preset table, `custom` … still weave correctly." | `index.ts:1232` | Empty `catch` on a deep import |
| "The JSX runtime only exists inside the omp host; without it the panel still works, keys only." / "Fall through to the plain rows object." | `index.ts:888, 907` | Discarding every load and mount error of `configview.tsx` |
| "Not persisted (read-only or full disk): still learn for the rest of this process." | `index.ts:553` | Divergence between memory and disk |
| "(tests and tools; routing uses mutateLearning)" | `index.ts:559` | Test-only method on the production class |
| "the rows themselves never exceed the remaining width" | `index.ts:1283` | An invariant asserted in prose |
| "No file yet." / "Created below." / "New file." | `store.ts:102, 115`, `config.ts:474` | Swallow-all `catch` |
| "after LOCK_WAIT_MS the update goes ahead unlocked rather than stall the session" | `store.ts:167-169` | A lock that does not exclude |
| "Once per editor: a failed listing is shown and retried only on request, never on repaint." | `configui.ts:369` | I/O from the render path |
| "Pure module" | 15 file headers | A boundary with no check |
| "Test doubles implement only the host members the router touches." | `test/run.ts:469` | 10 `as unknown as` casts; hid finding 2 |
| "Config/state paths are read from env at call time, so setting env before `run()` isolates tests." | `test/run.ts:4` | Ambient configuration; one config file shared by every test |
| "Patterns are compiled once per config and run on the start of the prompt only…" | `index.ts:209-210` | The only thing keeping a user regex bounded |
| "A terminal cell is not a character…" | `report.ts:44-46` | A rule 19 sites do not follow |
| "Own entries only: `s.tiers.constructor` would otherwise find Object's…" | `learning.ts:55`, `backtest.ts:32-36` | A rule that must be remembered at every access |

Comments that carry an external constraint and should stay: `gateway.ts:65` (`BUN_BE_BUN`), `gateway.ts:92`
(readline splits on U+2028), `gateway.ts:144` (the gateway cannot cancel), `config.ts:325` (why the timeout floor),
`index.ts:413` (`setModel` resets thinking), `.github/workflows/test.yml:22`.

## 6. Prose rules that could be code

The repository has no agent rules file, so the rules are the ones implied by comments, commit subjects and the
README. Classified as (a) enforceable by a check, (b) removable by an API or structure change, (c) judgment.

| Rule as written today | Class | Replacement |
|---|---|---|
| "Pure module" (15 headers) | b, then a | Named directories plus a dependency rule; delete the headers |
| omp packages are imported type-only; runtime use is dynamic and lives in `configview.tsx` | a | `verbatimModuleSyntax` plus a restricted-import rule scoped by directory; delete the regex test |
| Rows are measured in terminal cells | a | Ban `.padEnd`, `.padStart` and width-by-`.length` in view code; message names `pad`, `padLeft`, `cells`, `clip` |
| Text from outside the process is cleaned before it is shown or logged | b | One sanitiser; `Seg` built only through a constructor that applies it |
| Tables keyed by file-supplied names use own-property access | b | `Map` (or one null-prototype dictionary type); the guards and `isReservedName` special cases go |
| A user regex only ever sees bounded input | b, then a | One `boundedRegex` wrapper; ban `new RegExp` elsewhere |
| Split gateway output on `\n` only | a | Restricted import of `node:readline` with that reason as the message |
| Handlers registered with the host never throw | b | One guarded registration function; ban direct `pi.on` |
| Scoring must never delay or break the turn (fire-and-forget) | a | `no-floating-promises`; one tracked background helper |
| Learning updates go through `mutateLearning`, never a stale copy | b | Make the in-memory state read-only outside it; remove `saveLearning` |
| Config and state paths come from the environment at call time | b | Inject paths, clock and RNG at construction; ban `process.env`, `Date.now`, `Math.random` outside the composition root |
| "Bump `RUBRIC_VERSION` when the classifier rubric/question shape changes" (`config.ts:124`) | a | Snapshot of the generated question schema keyed by version; changing one without the other fails |
| Loading config must never throw (`config.ts:499`) | a | Property test over arbitrary JSON |
| Tier array order is ascending capability (`config.ts:25`, `policy.ts:51`) | c | Stays as a documented invariant; property tests cover the consequences |
| Files are private (`0o600` / `0o700`) | b | One write helper in the store |
| Changelog follows Keep a Changelog and SemVer (`CHANGELOG.md:3-5`) | a | Check that `package.json` version, top changelog entry and tag agree |
| Actions are pinned to commits (`test.yml:22`) | a | Workflow lint; low priority |
| The directory must be named `autorouter` (`README.md:43`) | c | External constraint of omp's discovery; stays |
| A duplicate model listing resolves to the alias, not the file path (`models.ts:179`) | c | Domain heuristic; stays, with a test |
| When to charge a failure to the router's pick versus the user's manual switch | c | Judgment; belongs in the architecture notes |

Recurring corrections in history that left no check: prototype-safe keys, cell-width layout, sanitised text, private
file modes, bounded regexes, "tests that could not fail" (`git log --grep '^fix\|^test'`).

## 7. Verification gaps

| Question | Answer |
|---|---|
| Build and run headlessly? | Unit tests: yes, 6.5 s, no network. The extension inside omp: no documented way. |
| Run one test? | No. The custom runner has no filter; all 111 tests share `process.env` and one temp directory. |
| Safe place to run the real thing? | No. The only documented install path is the live extensions directory. omp offers `--no-extensions -e <file>`, `-p`, `--mode json\|rpc` and `--no-ui`, which is enough for a sandbox; nothing uses them. |
| Drive the app and collect evidence? | No driver. `/router` reports are stored as plain row data (`details.rows`), which would make text transcripts cheap. The TUI editor would need a PTY. |
| Fake judge for a sandboxed run? | Not possible today: the gateway command is fixed (`gateway.ts:188`), and the injection seam (`opts.gateway`) is only reachable from tests. |
| Are the host fakes checked against the host? | No (finding 2). |

Flows with no automated coverage against the real host:

- Extension load through the default export, including `weaveStatusSegment` against the real settings registry
  (only the pure `wovenLayout` is tested).
- `configview.tsx` (never loaded by any test).
- `before_subagent_spawn` with the real event shape.
- `setModel` / `setThinkingLevel` with real model objects and levels.
- The real `omp auth-gateway stdio` protocol (tests use a fake script that speaks the same lines).
- Message renderer on session resume.
- Two processes updating `learning.json` concurrently (the lock is tested in one process).

Existing strengths worth keeping: a pure reducer for the editor with seeded key-storm tests (`configfsm.ts`,
`test/run.ts:909`), injected transport and clock in the evaluator, view models as plain data, a real child process in
the gateway tests, and a redaction test table.

## 8. Baseline metrics

| Metric | Value | Source |
|---|---|---|
| History | 32 commits in about 16 hours (2026-12-09 22:33 → 2026-12-10 14:42 UTC), one author, all direct to `master` | `git log` |
| Pull requests | None found; 0 merge commits | `git log --merges`, `gh pr list --state all` |
| Reverts | 0 | `git log --grep revert` |
| Fix share | 11 of 32 commits (34%), all between v0.2.0 and v0.3.0 | commit subjects |
| Churn | +10,572 / −1,050 lines; `test/run.ts` and `README.md` in 23 commits each, `index.ts` in 16 | `git log --shortstat` |
| Releases | v0.2.0, v0.3.0 | tags |
| Tests | 111 pass, 0 fail, 6.5 s | `BUN_BE_BUN=1 omp test/run.ts` |
| Type errors (`strict`) | 27 | scratch `tsc` |
| Lint errors | not measurable (no linter) | |
| Judge latency, this machine | p50 244 ms, p95 610 ms, max 667 ms over 35 classified decisions | `decisions.jsonl` `latencyMs` |
| Routing outcomes, this machine | 36 decisions: 23 switch, 13 keep; 1 judge-unavailable; 34 outcomes: 33 `turn_ok`, 1 `override` | same |

The sample is one day on one machine; treat the latency figures as a floor to defend, not a distribution.

## Ranked backlog

Layer: 1 code design, 2 static checks, 3 verification, 4 prose. Effort: S under half a day, M one to two days,
L more. Blast radius is what a mistake in the item could break.

| # | Item | Layer | Impact | Effort | Blast radius |
|---:|---|:---:|---|:---:|---|
| 1 | **Type-check gate.** `tsconfig.json` (`strict`, `verbatimModuleSyntax`, `noUnusedLocals`, `noImplicitReturns`), TypeScript and host packages as pinned dev dependencies, `typecheck` script, CI step. Fix the 27 errors in the same series; replace the hand-mirrored host shapes with `Pick<>`s of host types. | 2 | Highest: converts every host-contract mistake into a build failure | M | Adds dev dependencies and a lockfile to a repository that has none; no runtime change |
| 2 | **Fix `byAgentName`** (finding 2) with a test typed against the real event; resolve `thinking: "auto"` against the host's levels. | 1 | High: shipped bug | S | Subagent routing only |
| 3 | **Separate development from the live install.** Work in a clone outside `~/.omp/agent/extensions`; one command starts omp with `--no-extensions -e <checkout>/index.ts` and sandboxed config and state paths. | 3 | High: removes the chance that an agent's broken edit takes down the session doing the editing | S | Workflow only |
| 4 | **Lint and format gate.** Formatter check plus a linter with type-aware rules (`no-floating-promises`, unused caught errors, `no-empty`), failing CI. One mechanical reformat commit. | 2 | High: carrier for every later rule | M | Reformat touches every file once; no behaviour change |
| 5 | **Delete dead and misleading code.** `formatLearning`, `Backend` and `omp*` residue, unused locals and imports, orphan comments, stale test options, unused exports; gate with an unused-export check. | 1 + 2 | Medium: removes patterns agents would extend | S | Low |
| 6 | **Single sources of truth.** Thinking levels (6 → 1), tier-name rule (2 → 1), defaults (15 literals → 0), sanitiser (3 → 1), meter (2 → 1), `errorMessage` (27 sites), `clamp` (26 sites), price cell, rank lookup, breaker shape. Then lint bans for `as Error` and `.padEnd` / `.padStart` in view code, with allowlists burned to zero. | 1 + 2 | High: most of section 3 | M, in 3-4 PRs | Display strings and validation limits; one user-visible change (tier-name limit) needs a decision |
| 7 | **Narrow the catches.** ENOENT-only at the three swallow-all sites; log the two silent handlers; distinguish "view module unavailable" from "view module broken"; surface a corrupt `learning.json` instead of overwriting it. | 1 | Medium: failures become visible | S | Error paths only |
| 8 | **Directories that state the boundary** (`domain/`, `infra/`, `view/`, `host/`, root `index.ts` kept as omp's entry), split `config.ts` into schema and file I/O, break the `configfsm` ⇄ `configui` cycle, move Markdown rendering out of `backtest.ts`. Dependency rule in CI replaces the 15 headers and the regex test. | 1 + 2 | High: the layout becomes the instruction | M | Every import path; no behaviour change |
| 9 | **Inject clock, RNG, paths and environment** into `Autorouter`; ban the globals outside the composition root. Removes test `process.env` mutation and the 10 real-time sleeps. | 1 + 2 | Medium-high: deterministic tests, isolation | M | Constructor signatures; tests |
| 10 | **Typed codes instead of string protocols.** Unions for decision reasons, outcome sources and `tried` entries; structured config warnings (`path`, `code`, `fatal`). Serialised log stays v1-compatible through a codec at the store. | 1 | High: removes 10 prefix checks, 2 regex parsers, 1 prose-matching regex | M | Decision-log compatibility; backtests over old logs |
| 11 | **Validated persistence.** `readJsonl(name, parse)`; parsers for decision, outcome and corpus records that check `v`. | 1 | Medium: removes the unchecked-cast API | S-M | Log reading |
| 12 | **`Map`-backed tables for file-supplied keys.** Removes 11 guards, `setOwn`, and the reserved-name special cases where they only exist for safety. | 1 | Medium | M | Learning and backtest maths; serialised shape unchanged |
| 13 | **Option objects for `resolveTier` and `select`.** | 1 | Low-medium | S | Call sites |
| 14 | **Editor: judge loading as a reducer effect**, not a render side effect. | 1 | Low-medium | S | Editor |
| 15 | **Break up `Autorouter`**: guarded host registration, command dispatch, config edit and undo, and an explicit state machine for the pending turn (today four booleans). After 1, 8, 9, 10. | 1 | High: the file half of all commits touch | L | Core routing |
| 16 | **Tests on `bun test`**, one file per module, typed host fakes (`satisfies`), no shared environment. | 2 + 3 | Medium: agents can run one test | M | Tests only |
| 17 | **Driver and sandbox.** A gateway-command seam, a fake judge, a script that starts sandboxed omp in RPC mode, runs `/router …` commands and saves row transcripts; PTY capture of `/router models`. | 3 | High: evidence for user-facing changes | M-L | New tooling; needs a spike on omp's RPC mode |
| 18 | **Feature map** (`docs/feature-map.md`): 17 subcommands, chip states, editor screens, subagent routing, environment variables; command list checked against `HELP_ROWS`. | 3 | Medium | S | Docs |
| 19 | **Property tests**: `select` (ties, gates, bias bounds), learning (bounded, mean-zero bias, replay determinism), state budget, redaction (no listed secret survives, idempotent), config (validate never throws, is idempotent; `setPath` / `unsetPath` round-trip), rows never exceed width, breaker against a reference model. | 3 | Medium-high | M | Tests only |
| 20 | **Exhaustive interleaving checks** where order matters: pending-turn events (retry, fallback, agent end, manual switch) and the two-process `learning.json` lock. TLA+ only if lost updates are judged unacceptable; otherwise a small-scope exhaustive test. | 3 | Medium | M | Tests only |
| 21 | **Small consistency checks**: rubric-version snapshot, version / changelog / tag agreement, workflow lint. | 2 | Low | S | CI |
| 22 | **`AGENTS.md`**: commands, architecture map with the check that enforces each boundary, and the judgment calls from section 6 marked (c). Written last. | 4 | Medium | S | Docs |

Suggested order: 1 → 2 → 3 → 4 → 5 → 7 → 6 → 8 → 9 → 10 → 11 → 12 → 13 → 14 → 16 → 15, with 17-21 starting once
3 exists and 22 last.

Decisions needed before Phase 2:

1. **Tooling.** ESLint with typescript-eslint (custom messages, type-aware rules, restricted syntax and imports)
   plus a formatter, or Biome for both (faster, one binary, weaker custom rules). The audit assumes the first.
2. **Dev dependencies in a "nothing to build" repository.** Items 1 and 4 add `devDependencies`, a lockfile and an
   install step in CI. Users who `git clone` into the extensions directory are unaffected.
3. **Directory layout.** omp discovers `autorouter/index.ts`, so item 8 keeps a root `index.ts` that re-exports
   from `host/`. Confirm that is acceptable.
4. **Tier-name limit.** 24 or 32 characters, and whether duplicates are case-insensitive (item 6).
5. **One mechanical reformat commit** (item 4) is acceptable.

## Appendix: how the numbers were produced

- Tests: `BUN_BE_BUN=1 omp test/run.ts` (Bun 1.4.5 inside omp 19.4.11).
- Type errors: a copy of the tree in a scratch directory outside the repository, `typescript` and `@types/bun`
  installed there, `@oh-my-pi/*` 19.4.10 linked from the local Bun cache, `tsc --preserveSymlinks` with
  `target ESNext`, `module Preserve`, `moduleResolution bundler`, `types ["bun"]`, `allowImportingTsExtensions`,
  `verbatimModuleSyntax`, `skipLibCheck`, `jsx react-jsx`, `strict`. Stricter flags were added one at a time.
- Pattern counts: `rg` over `*.ts` and `*.tsx` excluding `test/`, comment and import lines excluded for casts.
- Unused exports: each exported name searched across all other files.
- Local metrics: aggregates over `~/.local/state/omp-autorouter/decisions.jsonl` (counts and `latencyMs` only).

## Outcome (after Phases 2 to 5)

A snapshot taken when the last pull request of the series was opened; `bun run scorecard` prints the current numbers.

| | At the audit | Now | Held by |
|---|---|---|---|
| Type check | none; 27 `strict` errors against omp's types | `tsc` `strict`, 0 errors | `bun run typecheck` |
| Lint and format | none | typescript-eslint (type-aware), this repository's own rules, Prettier | `bun run lint`, `format:check` |
| Repository rules proven on examples | 0 | 34 cases: each rule fires on the bad form and is quiet on the good one | `bun run test:lint` |
| Ways to switch a check off | unrestricted | none: such comments are refused and ignored | `local/no-switch-off`, `noInlineConfig` |
| Layout | 20 files in the root, `index.ts` 1,385 lines | `src/{domain,view,infra,host}`, largest file 1,024 lines | import rules per layer, no cycles |
| Type assertions in sources | 57 | 18 | `scorecard.json` |
| `catch` that ignores the error | 22 | 14 | `scorecard.json` |
| Clock, randomness, environment read in logic | `Date.now` ×14, `Math.random` ×4, `process.env` ×4 | 0 outside `src/infra` | lint |
| Tests | 111 closures in one file, own runner, shared state, 10 real sleeps | 160 tests in 21 files, `bun test`, a sandbox each, any order, no timers | lint (`timer`), `useSandbox` |
| Fake host | hand-written, behind `as unknown as ExtensionAPI` | type-checked against what the router needs of omp, events typed by omp | `src/host/port.ts`, `test/types/` |
| Inputs nobody thought of | none | 15 properties on generated input; turn and breaker checked for every event sequence (54,240 and 299,008) | `bun run test` |
| The extension in a real omp | by hand | 6 end-to-end tests and every command of the feature map, in the pinned omp, in CI | `bun run e2e` |
| Do the tests notice a bug? | unknown | 30 planted faults, each caught | `bun run mutants` |
| Where things are | the README | `docs/features.md`, checked against the repository | `test/featuremap.test.ts` |
| Prose for agents | none | `AGENTS.md`, 45 lines, capped at 60, its commands and paths checked | `test/docs.test.ts` |
| CI | one step | eight checks, each a step, the same as `bun run check` | `test/release.test.ts` |

Bugs the checks found on the way, none of which a test had caught: `byAgentName` never matching (the type check, finding 2 above); a report that would have printed `[object Object]` after a type change (`no-base-to-string`); two tests that only passed in file order (per-test sandboxes); two rules of the pending turn that were stated wrongly, and one inconsistency that is still open (the exhaustive check); a stored report row drawn wider than the terminal (a property); tier names compared ignoring case in one direction only in the tests (a planted fault).

Still open:

- A provider retry makes a turn not clean (no `turn_ok`), a provider fallback does not. Kept as it was; one line in `turnStep` either way. A product decision.
- `deepMerge<T>` returns `T` by assertion (3 of the 18), so `validateConfig` is handed an `AutorouterConfig` that nothing has checked yet. It should take `unknown`.
- `routeSubagents.byRole` and `byAgentName` are still plain objects keyed by names from a file, guarded by `Object.hasOwn`.
- A routed turn is run end to end once (`e2e/host.e2e.ts`, against a fake model server); retries, fallbacks and races are covered by the fake host only.
- `noUncheckedIndexedAccess` is off (277 errors at the audit, not re-counted).
- The workflow's "tag equals version" step has only ever been read, not run: it runs on tag pushes.
