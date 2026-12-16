# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.5] - 2026-12-16

### Added
- A named omp profile with an `autorouter.json` in its agent directory routes with that file and keeps its state in
  `autorouter-state/` beside it, without `OMP_AUTOROUTER_CONFIG` and `OMP_AUTOROUTER_STATE` having to point there. A
  profile without the file shares the user's config and state, as before.

## [0.4.4] - 2026-12-14

### Fixed
- `/router log N` shows the last N decisions however many outcome records follow each; N below 1 shows one.
- A `/router good|bad` note and the error text in a `setModel_failed:` reason are cleaned and redacted before they are written to the decision log; they were stored as received.

### CI and packaging
- `bun run sandbox` starts the fake model server too, so plain prompts work from the command line: they are routed
  and answered by `sandbox/small` or `sandbox/big`, and the output names the model asked. With a model server the
  sandbox has no other provider, so nothing it runs can reach a real model.

## [0.4.3] - 2026-12-13

### CI and packaging
- `package.json` declares the extension (`omp.extensions`), so the router loads when it is installed as a plugin
  (`omp plugin install`, a marketplace entry) and not only from `~/.omp/agent/extensions/autorouter`.

## [0.4.2] - 2026-12-13

### CI and packaging
- `bun run e2e` runs a routed turn in the pinned omp: a plain prompt is classified by the scripted judge, the session
  moves to the tier's model, a fake model server (`scripts/fake-model.ts`) answers, and the decision and the clean-turn
  outcome are logged. A planted fault (the router never switches the model) proves it fails when routing breaks.

## [0.4.1] - 2026-12-13

### Changed
- Indexing is checked (`noUncheckedIndexedAccess`): a tier, element or regex group that is not there is handled where
  it is read. A tier edit with an index that names no tier is refused ("no such tier") instead of throwing, and
  the policy with no tiers keeps the current model.

### Fixed
- `routing.routeSubagents.byRole` and `byAgentName` entries whose value is not a non-empty string (a number, a blank)
  are dropped with a warning instead of reaching the spawn and throwing there. Once validated the two mappings are
  Maps, so a name such as `toString` or `__proto__` can only ever be a name.
- `validateConfig` takes any parsed config content, not a config that was already merged with the defaults, and
  merges it itself; content that is not a JSON object gives the defaults and a warning instead of an exception.

## [0.4.0] - 2026-12-11

### Added
- `routing.routeSubagents.classify`: each `task` subagent is classified on its own assignment (the batch's shared
  context plus the item's task) and spawned on that tier's model, so a long run split into steps gets a model per
  step. Mappings and caller-pinned models take precedence; decisions are logged with trigger `subagent:<agent>` and
  do not replace the session's decision that `/router good|bad` rates.
- `verify`: configured checks (tests, lint, build) run when the main agent is about to stop after a routed prompt.
  A failure continues the run with the failing output (omp's `session_stop` hook), up to `verify.maxAttempts`;
  after `verify.escalateAfter` failures the session moves one tier up. Results are logged as `verify_fail` /
  `verify_pass` outcomes and move learning directionally (failure: bias toward the tier above; pass: gate decay
  only), weighted by `learning.verifyWeight`.

### Changed
- A turn that omp failed over to another model counts as a clean turn for its tier (it earns the clean-turn reward);
  the failure is charged to the model's circuit, which stays open for the cooldown. This was already so; it is now
  stated and tested.
- Tier names follow one rule everywhere: at most 24 characters, and two names that differ only in case are the same
  name. The config file used to accept 32 characters and case-only differences that the `/router models` editor
  refused; a tier that no longer qualifies is skipped with a warning, as other invalid tiers are.
- `/router config set` refuses an edit that would make the router skip a tier (a name that is not valid, or no
  model), as it already refused a reserved or duplicate name. It used to be saved, and the tier disappeared with a
  warning.
- Three config warnings are worded with the setting first, like the others: `tiers[1].thinking: unknown "…"`,
  `tiers[1].criteria: 5000 characters, cut to 2000`, `tiers[1]: "name" has no model …`.
- A model that advertises only thinking efforts the router does not know keeps the tier's configured level instead of
  being sent the unknown effort.

### Fixed
- Editor changes build on the config file as it is, not on the router's older copy: a tier edit is refused (and the
  file reloaded) when the file's tiers changed since the editor loaded them, and an undo is refused, keeping its
  entry, when the file was changed after the edit it would undo.
- `before_agent_start` no longer classifies prompts in the TUI and RPC modes, where `input` already routes what
  the user typed and the event also carries harness prompts (auto-continue, resume, skill kickoffs).
- `routing.routeSubagents.byAgentName` never matched: omp's `before_subagent_spawn` event carries the agent name as a
  string, and the router read it as an object. Mappings by agent name now apply; `byRole` was unaffected.
- A `learning.json` that is not valid JSON was read as empty and overwritten by the next update. It is now moved to
  `learning.json.corrupt`, a config warning says so, and learning starts fresh.
- An error while recording a provider retry or the end of a turn was discarded. Every handler the router registers
  with omp now logs its failures under the event's name (omp's log) and still never throws into omp.
- Only a missing file is treated as missing. A log rotation that fails, a salt file that cannot be read, or a config
  path that cannot be resolved (for example a symlink loop) is now an error instead of being handled as "no file yet".
- When the editor's mouse-capable view cannot be loaded or mounted, the reason is logged; the keys-only panel is still
  used.
- Report columns (`/router status`, `models list`, `log`, `backtest`, `help`) are sized and padded in terminal cells
  everywhere. A model id or tier name with wide glyphs (CJK, emoji) was measured in UTF-16 units in several tables, so
  it was cut short although there was room.
- `/router status` and `/router log` colour a decision's reason as `/router explain` does: red when no judge
  answered, no model could be resolved or the switch failed or was refused, amber when the classifier was unsure.
  Status showed a failed switch and an unsure answer in grey, and the log showed an exploration in red.
- A refused `/router config set` no longer prints `✓ path = <the old value>` above the `not saved` line: it prints
  only the refusal.
- In the `/router models` editor the cursor follows a tier that was added, moved or deleted also when the save came
  with a warning.
- A line in `decisions.jsonl` or `corpus.jsonl` that is not a record this version understands (another format
  version, a missing or mistyped field, a hand edit) is left out of `/router log`, `explain`, `learn rebuild` and
  `backtest`. Any JSON object with the right `kind` used to be taken as a record, whatever its fields held.
- A stored report row whose fill segment held more than one single-cell character was drawn wider than the
  terminal. A fill now takes the cells that are left and no more.

### CI and packaging
- The sources and tests are now type-checked (`bun run typecheck`, TypeScript `strict`) against omp's own type
  declarations, pinned as dev dependencies, and CI fails on any error. The router's view of a model
  (`CatalogModel`) is checked against omp's `Model` instead of mirrored by hand, and model selection is generic over
  it, so the model handed to `setModel` is omp's own object by type as well as in fact.
- ESLint (typescript-eslint, type-aware recommended rules) and a Prettier format check now run in CI, and the
  sources were reformatted once (`.git-blame-ignore-revs` lists that commit). The rule that omp's packages are only
  imported as types or dynamically moved from a regular expression in the test file to a lint rule, which also
  catches multi-line imports; `test/lint-rules.ts` tests the repository's rules. Violations that predate a rule are
  listed in `eslint-suppressions.json` and counted by `bun run lint:debt` (78 at introduction, 76 of them in the
  test file).
- Unused exports, files and dependencies now fail the build (`bun run unused`, knip). What it found is removed:
  `formatLearning` and `padLeft` (no callers), 21 exports only their own file used, and the one-member `Backend`
  type left over from an earlier multi-backend design.
- The sources moved into `src/domain`, `src/view`, `src/infra` and `src/host`; the root `index.ts` re-exports the
  extension, so installing and loading are unchanged. Lint rules enforce what each directory may import (and that
  `src/domain` and `src/view` do no I/O and never read `process`), and refuse import cycles. The config schema and
  validation (`src/domain/config.ts`) are now separate from reading and writing the file (`src/infra/configfile.ts`).
- The router is handed its clock, its randomness, its config file and its state directory (`RouterDeps`); only
  `src/infra` reads the real ones, and a lint rule refuses `Date.now()`, `new Date()`, `Math.random()` and `process`
  anywhere else. `select` explores only when given a random source, so replays (`/router explain`, `/router test`,
  backtests) are deterministic by construction instead of by a flag.
- The codes the decision log stores as text (a decision's reason, what became of each candidate model, an outcome's
  source) are typed, and written and read in one module (`src/domain/codes.ts`); the log format is unchanged. A lint
  rule refuses taking a reason or a source apart with string methods.
- Config warnings are records (`path`, `message`, `fatal`) instead of sentences, and a config edit returns
  `saved` / `refused` / `unchanged` instead of a list of strings. Whether an edit is refused is decided by `fatal`,
  set where the warning is produced, not by matching the warning's wording.
- The decision log and the corpus are read through parsers that check every field (`src/domain/records.ts`);
  `Store.readJsonl` takes the parser as an argument instead of a type parameter. A lint rule refuses `JSON.parse(…)
  as T`.
- Tables keyed by names that come from files (learned stats per tier, the backtest counters and confusion matrix)
  are `Map`s, so a name such as `constructor` is only ever a key. The `Object.hasOwn` guards around them are gone,
  `learning.json` is written through `serializeLearning` (same format), and `Store.writeJson` only accepts JSON
  values, so a `Map` cannot be written as `{}` by mistake. `test/types/tables.ts` holds the cases that must not compile.
- No function takes more than four positional parameters (lint): `resolveTier` takes the tier's index, the pool,
  the turn's needs and the blocked models as one object, `applyReward` and `Autorouter.reward` take the outcome as
  one object, and the editor takes its screen as one. An unresolved tier and a resolved one are distinct types.
- The `/router models` editor asks omp for its judge models when the cursor reaches the Judge section, as part of
  handling that key or click, instead of from the code that draws the section. The list's state (not asked, loading,
  listed, failed) is one value instead of three fields. Tests no longer wait on timers (lint): they run the event
  loop one turn (`flush`).
- The tests run under `bun test`, one file per part of the router, and each test gets its own config file and
  state directory instead of sharing two paths set in the environment. They pass in any order and one file at a
  time. `loadConfig` and `StdioGateway` take the environment as an argument. The list of allowed lint violations is
  empty and gone.
- The router names what it needs of omp (`RouterHost`, `RouterContext`, `RouterRegistrar` in `src/host/port.ts`)
  instead of taking omp's whole API. omp's objects and the tests' fake host are both checked against those types, so
  the fake is no longer cast to omp's types, and a fake event is checked against the payload omp declares for it.
  Lint refuses `as unknown as` in the sources.
- What may be charged for a routed turn (a failure to the model's circuit, a penalty or a clean-turn reward to the
  tier, a scoring request) is decided by one pure state machine (`src/domain/turn.ts`) instead of four methods that
  shared mutable flags. A test runs every sequence of up to four events (54,240) against its rules.
- Editing the config file and undoing an edit is its own class (`ConfigEditor`, `src/host/configedit.ts`), with
  four named things it needs from the router.
- `src/host/extension.ts` (1,716 lines) is now four files: `router.ts` (the router), `commands.ts` (the `/router`
  subcommands and reports), `configedit.ts` and `extension.ts` (the wiring into omp, 220 lines).
- Three more things are checked: the question the judge is asked matches the digest recorded for `RUBRIC_VERSION`
  (changing the wording without a new version fails), the newest release in `CHANGELOG.md` is `version` in
  `package.json`, and the workflow pins its actions to commits, uses the Bun the types describe, and runs every step
  of `bun run check`. A pushed `v*` tag must equal the package version.
- `bun run sandbox -- "/router …"` runs `/router` commands in a real omp (the one pinned in `devDependencies`) with
  this working tree as its only extension, an empty home directory and a scripted judge, and prints each report.
  `bun run e2e` asserts on the same thing and runs in CI. For both, `OMP_AUTOROUTER_GATEWAY` (a JSON array) names a
  command to run in place of `omp auth-gateway stdio`.
- `docs/features.md` maps each feature to its source files, its tests and a command that shows it. A test fails when
  a path, name or test it gives is gone, or a source file, test file or `/router` subcommand is missing from it;
  `bun run e2e` runs every command it lists.
- Property tests (`test/properties.test.ts`, with fast-check): fifteen laws tried on generated input, among them the
  guarantees of a validated config, the limits on learned bias and gates, learning state that survives a restart at
  any point, rows and text that fit their width, and lines that read back as written.
- The circuit breaker is checked against its state diagram for every sequence of failures, successes, resets and
  waits up to six events on two models (299,008 sequences), as the pending turn already was.
- `bun run test` gives each test 30 s instead of Bun's 5: a runner is two to three times slower than a workstation,
  and twice a test that was only slow there failed by timing out. `bun run check` and CI run the tests through it.
- `AGENTS.md`: what an agent (or a person) working on this repository needs and no check can say, in under 60
  lines. A test keeps its commands, paths and names true and its length down.
- A comment that switches a check off (`eslint-disable`, `@ts-ignore`, `@ts-expect-error` outside the type tests,
  `prettier-ignore`) is a lint error, ESLint ignores such comments (`noInlineConfig`), and lint warnings fail the
  build.
- `bun run mutants` plants 30 faults in a copy of the sources, one at a time, and fails unless the test file named
  with each one catches it (4 s). It found that tier names differing only in case were tested one way round only.
- `scorecard.json` limits the escape hatches in `src/`: type assertions (18), non-null assertions (0), `any` (0),
  `catch` blocks that never look at the error (14) and source files over 600 lines (4). A test fails when one is
  exceeded, and when one could be lowered and was not (`bun run scorecard --tighten`). CI prints the scorecard in the
  job summary. A pull request template asks which check now catches what the PR corrected.

## [0.3.0] - 2026-12-10

### Added
- Sequence diagrams (Mermaid) in the README for how a prompt is routed, how the gateway request and its failures
  work, what happens when the session changes mid-classification, learning and feedback, the circuit breaker, and the
  `/router models` editor's change and undo path.

### Changed
- README Privacy section now states what the judge receives and what is stored, describes redaction as best-effort,
  and no longer claims a 64 KiB response cap that was never enforced.

### Changed (repository)
- Example output and test fixtures no longer carry a machine-specific provider name, and commits are attributed to a
  GitHub noreply address. The history was rewritten for this, so commit ids changed again.

### CI and packaging
- The workflow pins its actions to commits and Bun to 1.4.5 (the version the tests run with), runs on pushes to
  `master`, `v*` tags and pull requests instead of both push and pull request for every branch, and cancels superseded
  runs. A test now enforces the host constraint that omp's own packages are only imported as types (or dynamically).
- `package.json` no longer carries `engines.omp` (not an npm engine) or an inert `files` list.
- README: install text no longer asserts the repository is private; key-encoding claim narrowed to what is handled;
  `backtest` notes that live and corpus modes call the judge once per item.

### Tests
- Tests that could not fail were replaced: replay is now compared with online learning (not with itself), widths are
  checked against the runtime's own cell width with CJK and emoji fixtures, the gateway test no longer re-injects
  `BUN_BE_BUN` itself, the judge-scoring test covers a middle tier and a secret in the answer, and the editor storm runs
  against the real router (adds, renames, deletes, undo, short terminals) and checks the config file after every step.
  New coverage: the breaker's half-open trial through the router, redacted excerpts in the log, `parseCliValue`.

### Fixed
- A classification still running when the session changed (`/new`, resume, switch) applied its answer to the new
  session: it switched the new session's model and planted a stale decision that a later manual model change was
  judged against. The answer is now dropped.
- Gateway: a restarted child's requests were failed by the previous child's late exit, which also triggered the
  five-minute judge back-off. Requests are now tied to the child they were written to.
- Gateway: lines are split on `\n` only (a prompt or judge answer containing U+2028/U+2029 split the JSON-lines
  stream and could never be classified), and a line over 4 MiB drops the child instead of being buffered without bound.
- Text from outside the process (a judge's model name or error message, the gateway's stderr, the judge list) is
  stripped of control characters, including terminal escape sequences, and length-capped before it is shown or logged.
- `evaluator.omp.timeoutMs: 0` meant "no deadline", letting a hung gateway hold every prompt for the host's whole
  handler budget; the minimum is now 250 ms.
- `/router judges` and the editor started the ~300 MB gateway child and left it running until the session ended on a
  router that had never classified anything; listing now releases it again.
- `/router config set tiers.0.thinking high` with no `tiers` in the file wrote `{"tiers":{"0":…}}` that JSON then
  lost, and the router silently fell back to its default tiers. Such paths now edit the effective tiers; a change that
  would make the router discard a section (fewer than two valid tiers, a section of the wrong type) is refused with
  `not saved: …` instead of written. `unset` on a list item no longer leaves a `null`.
- A `null` (or any non-object) line in `decisions.jsonl` broke `log`, `explain`, `good`, `learn rebuild` and
  `backtest`; such lines are skipped. The log is now rotated at `logging.maxBytes` (default 20 MB, one older file is
  kept and read too), and `log`, `explain` and `good` read only the end of it.
- Config file writes follow a symlinked config instead of replacing the link, keep the file's mode (new files are
  0600), and an existing state directory with loose permissions is tightened to 0700.
- The prompt hash in the decision log was an unsalted 64-bit digest, matchable across machines and guessable for short
  prompts; it is now keyed with a per-install secret kept in the state directory.
- `routing.skipPatterns` are compiled once, matched against the first 4000 characters of a prompt, and patterns that
  repeat a repeated group (`(a+)+`) are refused, so a user regex can no longer freeze the input path. Very long text
  is scrubbed at its two ends only, and tier criteria are capped at 2000 characters.
- Reports and the `/router models` panel measured rows in code points, not terminal cells: CJK text and emoji
  (the picker's 🔍 icon included) overflowed the width, and wide glyphs misaligned columns. Widths are now measured
  per glyph (CJK and emoji two cells, combining marks and joiners none, emoji sequences as one), rows are cut and
  padded by cells, and control characters in row text (ESC, newlines, tabs from a logged prompt or a model list) are
  shown as spaces instead of being passed to the terminal.
- `/router models` in a short terminal: the section list now scrolls to the selected section (before, sections below
  the visible rows were unreachable and unclickable), the help and message rows stay inside the panel, and the
  criteria editor scrolls to the caret and shows `line n/m` instead of cutting long text after two lines. The editor
  moves and deletes by glyph, so the caret can no longer land inside an emoji sequence or an accented letter.
- Stored report messages with a shape the renderer does not understand fall back to their text instead of throwing.
- `/router models` text fields: pasting 20,000 characters took seconds (each character was a full state update; it is
  now one edit), and criteria were unbounded (now 2000 characters, names 24, search 200). A bracketed paste reaching
  the keys-only fallback view was executed as keystrokes (a `q` in it closed the editor, a `u` undid your last
  change); it is now inserted as text, with line breaks turned into spaces. Alt/Super chords no longer type their
  letter or act as commands, and Alt+letter no longer cancels the text editor as a lone Esc does.
- `/router models`: pressing `⌃Z` in a text field threw away the typed text even when there was nothing to undo; and a
  click on the footer undo button with the criteria editor open left the editor open on a tier that had moved, so
  Enter saved the half-typed text onto a different tier. Undo now leaves text fields, pickers and confirmations, and does
  nothing in them when there is nothing to undo. The "N saved" counter counted refused and no-op edits; it now follows
  the editor's real undo history.
- Circuit breaker blame: a turn that ended in an error counted as clean (it cleared the failure streak and earned a
  positive reward), so a model that fails without retrying never opened its circuit. A fallback after a manual
  `/model` switch was charged to the router's pick, and a retry after a manual switch was still logged against the
  routed tier. Failures are now charged only to the model the router picked: a fallback names the model it left
  (`from`), a retry or error counts only while the session is still on the pick.
- `/router off` and `/router dryrun` survived `/new`; they now reset with the session, as documented.
  `/router good|bad` could rate another session's (or process's) decision from the log; it only rates this session's.
- A steer typed while the agent was streaming suppressed any later prompt containing its text (a steer "ok" swallowed
  "why does the token refresh…"). Skipped steers are now matched as whole lines and expire after ten minutes.
- A config section of the wrong type (`"routing": null`, `"evaluator": 5`) made the extension fail to load, so
  `/router` was not available to repair the file. Such a section now falls back to its defaults with a warning.
- Redaction missed common secret shapes: `DB_PASSWORD=…`, `"apiKey": "…"`, quoted values with spaces, `token=…`,
  passwords in URLs, JWTs, `Authorization: Basic`, key blocks without an END line, and GitHub fine-grained, GitLab,
  Stripe, Hugging Face, npm and PyPI tokens. Private-key scanning is now linear.
- Several omp processes sharing the state directory erased each other's learning: each wrote its own in-memory copy
  of `learning.json`. Updates are now applied to the file as it is on disk, under a lock.
- Learning drifted one way: provider retries lowered a tier's bias and raised its gate, and nothing automatic brought
  a gate back down, so a busy tier could end up starved. Retries are now recorded in stats only, and clean turns let a
  raised gate decay (they still never move bias). Run `/router learn rebuild` once to drop drift from older versions.
- A reward that is not a finite number (a damaged log line) turned every bias into NaN on `/router learn rebuild`.
- Undo in the editor rolled back everything learned since the change; it now restores only the stats that a tier
  rename or delete moved. Renaming a tier to its own name no longer deletes its stats.
- With several models at the same price (free local models, a flat-rate plan) every tier resolved to the same model.
  Equal-priced models are now spread across the tiers, ranked by the parameter count in their names when present;
  only a model listed twice (file path and alias) is treated as one.
- A tier named `constructor`, `toString` or similar corrupted the learning state; such names are now refused.
  A corpus line with `"expected": "__proto__"` could modify `Object.prototype` for the whole omp process; labels
  that are not configured tiers are now scored as unlabeled and reported, and count tables only use own keys.
- `/router models`: when listing judges failed, the Judge section asked again on every repaint (hundreds of
  requests a second). It now asks once, shows the error, and retries when you press Enter on it.
- `/router models`: an edit or undo that could not be saved (config file hand-edited into invalid JSON, read-only,
  disk full) threw into omp's input loop. The panel now shows `not saved: …`. Any other exception in the editor
  closes it with a message instead of reaching the host, and the undo history always ends with the editor.
- Exceptions in the `retry_fallback_applied` and `session_shutdown` handlers, and in `/router` output, are contained.

## [0.2.0] - 2026-12-10

### Added
- **Interactive `/router models` editor** with a two-pane layout like omp's `/model` selector. Per tier: model chain
  (pin a model, `auto`, `@role`, ordered fallbacks) with a searchable picker, thinking level, `prefer`, max cost, min
  context and required reasoning, and the criteria text the judge reads. Pool, judge, policy and learning settings are
  editable too. Every change is written to the config file immediately.
- **Tier management:** add, rename, reorder and delete tiers. Renames and deletes repoint `routing.defaultTier` and the
  subagent mappings, and carry or drop the learned stats.
- **Undo** (`u` / `Ctrl+Z` / the footer button) for changes made in the editor, restoring the config file and learned
  stats.
- **Mouse support** in the editor: click, right-click, wheel and title-bar back.
- **Robust navigation:** a pure, seeded-tested state machine where `⎋` always goes back one level (three presses close
  the editor from anywhere); kitty keyboard protocol and `modifyOtherKeys` input are understood.
- **Dry run** (`routing.dryRun`, `/router dryrun on|off`): classify and log every prompt without switching models, and
  show what would happen.
- **Per-model circuit breaker** (`circuitBreaker.*`, `/router breaker [reset]`): a model that keeps failing right after
  the router switched to it is skipped for a cooldown, then retried once as a trial.
- **`/router explain [id]`:** one decision in full: judge probabilities, learned adjustments, policy outcome in words,
  candidate models with accept/reject reasons, result and rewards. `/router log` now shows decision ids.
- **Config validation for unknown settings,** with "did you mean" suggestions.
- **Themed, sectioned reports** for every `/router` subcommand (`status`, `models list`, `judges`, `test`, `log`,
  `learn`, `feedback`, `backtest`, `config`, `help`, `reload`), with width-safe rows and a plain-text fallback.
- Decision records now include the candidates tried, the thinking level, dry-run and would-switch flags and the open
  circuits.
- README: contents, install and quickstart; MIT `LICENSE`; `package.json`; GitHub Actions workflow that runs the
  tests on every push and pull request.

### Changed
- `/router models` opens the editor in the TUI; `/router models list` prints the pool ranking and tier assignments.
- Self-hosted judge example in the README is generic.
- The repository history was rewritten: the earliest commits were collapsed into a single root commit.

### Fixed
- Esc did nothing in terminals that report keys with the kitty keyboard protocol or `modifyOtherKeys`.
- Pasting multi-line text into the criteria editor saved at the first newline.

## [0.1.0] - 2026-12-09

Initial version.

- Classifies each user prompt with an omp **judge model** (System One) through `omp auth-gateway stdio` and switches
  the session to the matching tier's model and thinking level, across every provider omp is authenticated with.
- Three default tiers (`simple`, `standard`, `complex`) with `auto` model selection from the authenticated pool,
  explicit candidate lists with fallbacks, and per-tier selection filters; a per-turn fit guard for context size and
  image input.
- Routing policy: confidence gates, `onUncertain` / `onUnavailable` behaviour, skipped prompts, subagent routing,
  dedupe, steers typed while streaming are not routed.
- Learning: per-tier bias and confidence gates from explicit feedback, manual overrides and retries; opt-in judge
  scoring of routed answers.
- Backtesting (offline replay, live re-classification, labeled corpus), decision log and `/router` commands for
  status, judges, config, test, log, feedback and learning.
- Status-line chip woven into omp's status bar, and a themed `/router status` report.

[Unreleased]: https://github.com/frapposelli/omp-autorouter/compare/v0.4.5...HEAD
[0.4.5]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.5
[0.4.4]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.4
[0.4.3]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.3
[0.4.2]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.2
[0.4.1]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.1
[0.4.0]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.4.0
[0.3.0]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.3.0
[0.2.0]: https://github.com/frapposelli/omp-autorouter/releases/tag/v0.2.0
[0.1.0]: https://github.com/frapposelli/omp-autorouter/commits/645976d
