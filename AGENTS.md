# Working on omp-autorouter

An omp extension that routes each prompt to a model tier. This file holds only what the checks cannot tell you; the rest is enforced, and the error messages say what to do.

## Commands

```
bun install        # once
bun run check      # everything CI runs; a change is not done until this passes
bun test test/router.test.ts -t "dry run"      # one file, the tests whose name matches
bun run sandbox -- "/router status" "/router test tier:complex design the cache"
                   # a real omp with this tree as its extension and a scripted judge: see what the user sees
bun run format     # Prettier
```

No `bun` on the PATH: `BUN_BE_BUN=1 omp run check`, `BUN_BE_BUN=1 omp test …`, `BUN_BE_BUN=1 omp scripts/sandbox.ts …`.

## Finding things

`docs/features.md` maps every feature to its files, its tests and a command that shows it. It is checked against the repository: add what you add.

## When a check fails

- Read the message: each lint rule says what is wrong, why, and what to use instead. Do that. There are no `eslint-disable` comments and no suppression file in this repository; do not add the first.
- Never make a check pass by weakening it (a looser rule, a wider type, a deleted assertion, a skipped test). If the check is wrong, say so in the PR and change the check on its own, with the case that shows it.
- A property test prints a counterexample and a seed. The counterexample is the bug report: fix the code, or the law if the law was wrong, and say which.

## What no check can see

- **Nothing may throw into omp.** A handler that throws breaks the user's session. New entry points go through `guarded` (`src/host/extension.ts`) or `guardView` (`src/view/configui.ts`).
- **Prompt text is the user's.** It reaches the judge, and nothing else: not the log (a keyed hash; excerpts only when `logging.promptExcerpts` is on, and then through `redact`), not a session entry, not an error message. Text that comes from outside (a judge, a child process, a file) is shown through `cleanText`.
- **The log format is a contract with files already on users' disks.** `decisions.jsonl` lines written by any released version must keep reading (`src/domain/records.ts`). Add fields with a default; do not rename or repurpose one.
- **The question the judge is asked is versioned.** Changing its wording changes what logged decisions mean: `test/rubric.test.ts` will fail and tell you to bump `RUBRIC_VERSION`.
- **Routing and learning are behaviour users tuned their config to.** A change in what gets routed where, or in what moves a bias or a gate, goes in `CHANGELOG.md` under Unreleased in the user's terms, and is never a side effect of a refactoring.
- **`bun run sandbox` runs only `/router …` commands.** A routed turn needs a model: `e2e/host.e2e.ts` runs one against `scripts/fake-model.ts`, and the many variations (retries, fallbacks, races) are covered by the fake host (`mockHost` in `test/helpers.ts`), which is type-checked against what the router needs of omp (`src/host/port.ts`).

## When you are corrected

A correction that could recur becomes a check, not a sentence here: a type that makes the mistake unrepresentable, else a lint rule (`eslint.config.js`, with a case in `test/lint-rules.ts` showing it fire and stay quiet), else a test. Add to this file only what none of those can express.

A bug the tests had missed gets its test and is also planted in `scripts/mutants.ts`: `bun run mutants` breaks the code that way again and fails if the tests stop noticing.

## Pull requests

One concern each. The description says what changed, why, and shows the output of the checks you ran; a new check comes with the evidence that it fires on bad code.
