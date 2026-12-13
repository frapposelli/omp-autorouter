# Feature map

Where each thing the extension does lives, which tests hold it in place, and a command to see it.

- **Code**: the files to read first, with the names to look for in them.
- **Tests**: `bun test <file> -t "<text>"` runs the ones quoted.
- **Try**: `bun run sandbox -- "<command>"` runs it in a real omp with a scripted judge (see the README, "Tests").

This file is checked. `test/featuremap.test.ts` fails when a path here does not exist, a quoted name is not in the file it is given for, a test is not in its test file, a source or test file is in no entry, or a `/router` subcommand has no Try line. `bun run e2e` runs every Try command.

## Routing a prompt

On each prompt the judge classifies the work, the learned bias and gate pick a tier, and the session switches to that tier's model and thinking level; when the judge is unsure or unavailable the configured fallback applies.

- Code: `src/host/router.ts` (`route`, `apply`, `syncSession`), `src/domain/policy.ts` (`select`), `src/host/extension.ts` (`registerAutorouter`)
- Tests: `test/router.test.ts` "input routes to tier model + thinking", "classifier failure keeps the current model", "steer typed while streaming is not routed", "skipped steers match whole lines"; `test/learning.test.ts` "gate below confidence", "zero bias reproduces the classifier choice"; `test/properties.test.ts` "the selection is always one of the tiers"
- Try: `/router test tier:complex design the cache invalidation`, `/router test confidence:0.3 rename the helper`

## The judge

The classification question is built from the tiers' criteria and a bounded, redacted view of the conversation, sent through `omp auth-gateway stdio`, and the answer is validated, cached and coalesced. A judge that cannot be used is backed off.

- Code: `src/domain/evaluator.ts` (`buildQuestions`, `validateJudgeAnswer`, `SystemOneClient`), `src/domain/state.ts` (`buildState`), `src/infra/gateway.ts` (`StdioGateway`, `gatewayCommand`), `src/domain/transport.ts` (`GatewayTransport`)
- Tests: `test/evaluator.test.ts` "questions are generated from tiers", "judge answers need a known choice", "classification is cached and coalesced", "omp without a usable judge is backed off"; `test/gateway.test.ts` "speaks the JSON-lines protocol", "startup counts against the request deadline"; `test/rubric.test.ts` "the question the judge is asked is the one recorded"; `test/text.test.ts` "buildState fits budget"
- Try: `/router judges`, `/router test fix typo`

## From a tier to a model

A tier names a model, a list of candidates, or `auto`: the pool of available models is ranked by price and spread across the tiers. Thinking is clamped to what the model supports, and a switch must fit the live context.

- Code: `src/domain/models.ts` (`buildPool`, `resolveTier`, `effectiveThinking`), `src/host/port.ts` (`HostModel`)
- Tests: `test/models.test.ts` "pool: latest revision per family", "auto spreads default tiers across providers", "explicit candidate lists fall back", "thinking is clamped", "switch targets must fit the live context"
- Try: `/router models list`

## Learning from outcomes

Each tier has a bias and a gate that move with rewards: a manual model change after routing is a penalty, a clean turn lets a raised gate decay, `/router good` and `/router bad` rate the last decision, and an optional judge verdict scores the answer. The outcome log replays to the same state.

- Code: `src/domain/learning.ts` (`applyReward`, `replayOutcomes`, `parseLearning`), `src/domain/turn.ts` (`turnStep`), `src/host/router.ts` (`reward`, `rate`, `mutateLearning`)
- Tests: `test/properties.test.ts` "bias and gate stay inside their limits", "stopping and restarting anywhere changes nothing"; `test/learning.test.ts` "no update before minSamples", "replaying the outcome log reproduces", "clean turns never move bias", "judge verdicts are directional"; `test/turn.test.ts` "nothing is charged twice or to the wrong model", "the usual courses"; `test/router.test.ts` "judge scoring (opt-in)", "session change drops pending outcome", "two routers sharing a state directory"
- Try: `/router learn`, `/router good`, `/router bad too slow`, `/router feedback good`

## Circuit breaker

A model that fails several times in a row (provider retries, errors, refused switches) is taken out of rotation for a cooldown; tiers then use their next candidate or the nearest model in the pool.

- Code: `src/domain/breaker.ts` (`CircuitBreaker`), `src/host/router.ts` (`turnEvent`, `noteFailure`)
- Tests: `test/breaker.test.ts` "after every sequence of failures, successes, resets and waits", "switched off, nothing opens"; `test/models.test.ts` "circuit breaker: opens after N failures", "circuit breaker: blocked models are skipped"; `test/router.test.ts` "retries on the router's model open the circuit", "a refused switch counts as a failure", "after the cooldown the next switch is a trial"
- Try: `/router breaker`, `/router breaker reset`

## Subagent routing

Subagent spawns can be sent to a tier by role or by agent name, or classified on their own assignment so each step of a long run gets a model (off by default).

- Code: `src/host/subagents.ts` (`Subagents`, `noteTaskCall`, `model`), `src/host/extension.ts` (`before_subagent_spawn`, `tool_call`)
- Tests: `test/router.test.ts` "subagent mapping resolves tier names", "before_subagent_spawn: the event omp emits"; `test/steps.test.ts` "each task item is judged on its own assignment", "a dry run classifies and logs"
- Try: `/router config show routing.routeSubagents`

## Verification

Configured checks (tests, lint, build) run when the main agent is about to stop after a routed prompt: a failure continues the run with the failing output, repeated failures move the session up a tier, and the result teaches the tier directionally (off by default).

- Code: `src/host/verification.ts` (`Verification`, `onSessionStop`, `escalate`, `VERIFY_MARKER`), `src/domain/learning.ts` (`applyReward`), `src/host/extension.ts` (`session_stop`, `tool_result`)
- Tests: `test/steps.test.ts` "failing checks continue the run", "stops after maxAttempts", "verify outcomes are directional", "verify config", "the extension wires task assignments"
- Try: `/router config show verify`

## The config file

One JSON file over the defaults. Bad values fall back with a warning that names the setting; an edit that would discard a section is refused; writes keep a symlink and the file's mode.

- Code: `src/domain/config.ts` (`DEFAULT_CONFIG`, `validateConfig`, `setPath`, `tierNameError`), `src/infra/configfile.ts` (`loadConfig`, `writeUserConfig`), `src/host/configedit.ts` (`ConfigEditor`), `src/domain/numbers.ts` (`clamp`), `src/domain/types.ts` (`Json`)
- Tests: `test/properties.test.ts` "whatever a config file holds", "no path, however it is spelled, reaches Object.prototype"; `test/config.test.ts` "bad tiers fall back to defaults", "tier names: one rule", "unknown settings warn with a did-you-mean hint", "config file writes keep a symlink", "setPath refuses prototype pollution"; `test/router.test.ts` "/router config set: seeds tiers", "tier operations: add, rename, move and delete", "undo: restores the config file"
- Try: `/router config`, `/router config show routing`, `/router config set routing.minConfidence 0.6`, `/router config unset routing.minConfidence`, `/router reload`

## The interactive editor

`/router models` opens a keyboard and mouse editor for tiers, the pool, the judge and the policy. Navigation is a pure reducer; the panel only draws and applies effects through the router.

- Code: `src/view/configfsm.ts` (`reduce`, `reduceMouse`, `parseKey`), `src/view/configui.ts` (`ConfigUi`, `guardView`), `src/host/configview.tsx` (`configNode`), `src/host/commands.ts` (`configure`)
- Tests: `test/editor.test.ts` "keys edit tiers, pool and policy", "at most three Esc presses close the editor", "create, rename, reorder and delete a tier", "random key and mouse storms keep the config valid", "a change or undo that cannot be saved is reported in the panel"
- Try: `/router models`

## Reports and the status chip

Every `/router` answer is a list of rows drawn to the terminal's width in cells; the chip in the status line shows the tier, the model and the confidence.

- Code: `src/view/report.ts` (`fitRow`, `renderRows`, `cells`), `src/view/reports.ts` (`explainRows`, `logRows`, `helpRows`), `src/view/statusview.ts` (`statusRows`), `src/view/statusbar.ts` (`renderChip`, `wovenLayout`), `src/host/commands.ts` (`RouterCommands`, `statusView`, `explainView`, `logView`), `src/domain/textutil.ts` (`redact`, `cleanText`)
- Tests: `test/properties.test.ts` "a row is never drawn wider than the terminal", "cleaned text is one line of visible characters"; `test/reports.test.ts` "reports never exceed the terminal width", "status chip: tier colors follow the thinking ladder", "woven layout: status sits after model", "report columns are sized in terminal cells"; `test/text.test.ts` "display width: CJK and emoji", "rows are cut to terminal cells", "redact: secrets in the shapes they usually take"; `test/router.test.ts` "/router explain: one decision in full", "stored report rows: well-formed ones are drawn"
- Try: `/router status`, `/router explain`, `/router log`, `/router help`

## The decision log and the state directory

Decisions and outcomes are appended as JSON lines with a keyed prompt hash and no prompt text by default; the log rotates; the learning file is updated under a lock; a line or file that does not fit is left out or set aside, never trusted.

- Code: `src/infra/store.ts` (`Store`, `CorruptFileError`), `src/domain/records.ts` (`parseLogRecord`, `parseCorpusItem`), `src/domain/codes.ts` (`parseReason`, `formatCandidate`), `src/infra/system.ts` (`system`)
- Tests: `test/store.test.ts` "only a missing file is treated as missing", "the log rotates", "serialises writers across processes"; `test/records.test.ts` "reasons and candidates read back as what was written", "a line that does not fit is left out"; `test/router.test.ts` "decisions carry a keyed prompt hash", "learning state that is not valid JSON is kept aside", "prompt excerpts are redacted in the decision log"
- Try: `/router log 5`

## Backtest

Replays logged decisions under the current config: offline (what the learned bias would change), live (asks the judge again) or against a labelled corpus.

- Code: `src/domain/backtest.ts` (`offlineBacktest`, `liveBacktest`, `corpusBacktest`), `src/view/backtestmd.ts` (`renderOffline`, `renderLive`), `src/host/commands.ts` (`backtestCommand`)
- Tests: `test/backtest.test.ts` "offline backtest reports changes caused by learned bias", "corpus backtest builds a confusion matrix"
- Try: `/router backtest`

## Switches: on, off, dry run, skip patterns

Routing can be turned off for a session or for a run (`OMP_AUTOROUTER_DISABLED=1`), run dry (classify and log, never switch), and told to skip prompts by pattern or length.

- Code: `src/host/router.ts` (`dry`, `active`, `skipReason`), `src/host/commands.ts` (`dryRunRows`)
- Tests: `test/router.test.ts` "dry run: classifies and logs, never switches", "skip patterns: compiled once"; `test/config.test.ts` "honors OMP_AUTOROUTER_DISABLED"
- Try: `/router dryrun on`, `/router dryrun off`, `/router off`, `/router on`

## Living inside omp

The extension registers its handlers and the `/router` command; no handler throws into the host, and a failure is logged under the event's name. What the router needs of omp is written down as a small port, which the fake host in the tests is type-checked against.

- Code: `src/host/extension.ts` (`registerAutorouter`), `src/host/port.ts` (`RouterHost`, `RouterContext`, `RouterRegistrar`), `scripts/sandbox.ts` (`startSandbox`), `scripts/fake-judge.ts` (`classify`), `scripts/fake-model.ts` (`startFakeModel`)
- Tests: `test/router.test.ts` "handlers never throw", "host handlers: a failure is logged under the event's name", "the router takes its clock, randomness, config file and state directory"; `e2e/host.e2e.ts` "omp loads the extension, registers /router", "a routed turn", "a judge that is down is reported by the command"
- Try: `/router`

## Keeping the repository honest

The checks on what is written about the code: this map, the commands and paths in `AGENTS.md` and the README, the changelog against the package version, the workflow against `bun run check`, the lint rules against examples of what they ban, the tests against faults planted in the code (`bun run mutants`), and the escape hatches from the type system against their limits (`bun run scorecard`).

- Code: `test/featuremap.ts` (`featureMapProblems`), `scripts/mutants.ts` (`FAULTS`, `plantFaults`), `scripts/scorecard.ts` (`LIMITED`, `measureLimited`), `test/lint-rules.ts` (`cases`), `test/helpers.ts` (`mockHost`, `useSandbox`)
- Tests: `test/featuremap.test.ts` "each way it can go stale is reported"; `test/docs.test.ts` "every command, path and name", "AGENTS.md stays short"; `test/mutants.test.ts` "one they miss fails and says which test file let it through"; `test/scorecard.test.ts` "within the limits of scorecard.json", "each escape hatch is counted"; `test/release.test.ts` "every check runs", "the changelog's latest release is the package version"
- Try: `/router help`
