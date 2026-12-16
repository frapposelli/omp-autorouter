# omp-autorouter

An omp extension that classifies each user prompt with a System One (`/v1/systemone`) endpoint, then switches the session to that tier's model and thinking level. It works across every provider omp has authenticated. Routing gets better with use: the extension learns per-tier biases and confidence gates from feedback. You can backtest routing against logged decisions or against a labeled corpus.

The classifier contract matches [claude-autorouter](https://github.com/frapposelli/claude-autorouter). The only evaluator is a model omp lists as a `judge`; the router has no direct backend configuration of its own.

## Contents

- [Install](#install)
- [Quickstart](#quickstart)
- [Files and settings](#files-and-settings)
- [Classifier from omp's judge models](#classifier-from-omps-judge-models)
- [Model selection (any provider)](#model-selection-any-provider)
- [Routing flow](#routing-flow)
  - [Dry run](#dry-run)
  - [Circuit breaker](#circuit-breaker)
  - [Subagents: a model per step](#subagents-a-model-per-step)
  - [Config validation](#config-validation)
  - [/router explain](#router-explain)
  - [/router status](#router-status)
  - [Status line chip](#status-line-chip)
- [Learning](#learning)
  - [Judge scoring (opt-in)](#judge-scoring-opt-in)
- [Verification](#verification)
- [Long-running tasks](#long-running-tasks)
- [Backtesting](#backtesting)
- [Privacy](#privacy)
- [Commands](#commands)
- [Tests](#tests)
- [Changelog](#changelog)
- [License](#license)

## Install

**Requirements**
- omp 19.4 or newer (developed against 19.4.10). Extensions are loaded from `~/.omp/agent/extensions/`.
- At least one **judge** model omp can use, i.e. a provider you are logged in to that serves System One classifiers (for example TypeSafe Jev), or a self-hosted server declared in `models.yml` (see [Classifier from omp's judge models](#classifier-from-omps-judge-models)). Check with `omp models --kind judge`. Without a judge the router stays out of the way and keeps your current model.
- At least two models you can switch between (any providers omp is authenticated with).

**Install**

```sh
git clone https://github.com/frapposelli/omp-autorouter.git ~/.omp/agent/extensions/autorouter
```

The directory name must be `autorouter`: omp discovers `~/.omp/agent/extensions/autorouter/index.ts` on its own, and there is nothing to build or enable. Start omp (restart a running session) and the extension loads. To update, run `git pull` in that directory and restart omp.

**Uninstall or disable**
- Remove the directory, or
- add `extension-module:autorouter` to `disabledExtensions` in omp's config, or
- set `OMP_AUTOROUTER_DISABLED=1` for a single run.

## Quickstart

1. **Check for a judge.** Run `omp models --kind judge`. If the list is empty, `/login` to a judge provider first.
2. **Start omp** in any project. The status line shows a `◈ router` chip next to the model. Routing is on with defaults: three tiers (`simple`, `standard`, `complex`) that pick models from your authenticated providers.
3. **Look at the setup** with `/router`. It shows the judge, the model each tier resolves to right now, the routing policy and the last decision. `/router judges` lists the judges omp can use.
4. **Try a classification without switching:** `/router test refactor the auth module across three files`. It prints the judge's tier probabilities and the model that would be picked.
5. **Pick your models** with `/router models`. It opens an editor (mouse and keyboard; `⎋` always goes back one level, `u` undoes the last change). For each tier you can pin a model, set fallbacks, thinking level and cost caps, rename or add tiers, and edit the criteria text the judge reads. Changes apply immediately and are saved to your config file.
6. **Just work.** Each prompt you type is classified and the session switches to that tier's model and thinking level before the turn runs. The `◈ router` chip shows the active tier; set `routing.notify` to `true` for a notification on every switch.
7. **Teach it.** Rate a routing decision with `/router good` or `/router bad`; switching models by hand right after a routed turn counts as a mild "bad". Over time the router adjusts per-tier bias and confidence gates (`/router learn` shows them).
8. **Review.** `/router log 20` lists recent decisions with rewards, and `/router backtest` replays them under your current settings.

Turn routing off for the current session with `/router off` (and back on with `/router on`). The persistent switch is `enabled: false` in the config file.

## Files and settings

| What | Default | Override |
|---|---|---|
| Config (JSON) | `~/.config/omp-autorouter/config.json` | `OMP_AUTOROUTER_CONFIG` |
| State (decisions, learning, reports, corpus) | `~/.local/state/omp-autorouter/` | `OMP_AUTOROUTER_STATE` |

Under a named omp profile (`omp --profile work`) that has an `autorouter.json` in its agent directory (`~/.omp/profiles/work/agent/`), the router uses that file and keeps its state beside it in `autorouter-state/`, so the profile routes with its own tiers. A profile without the file shares the paths above. The two variables override either.

The config file holds only your overrides; they are deep-merged over the defaults. If `tiers` is present, it replaces the default tier list entirely. `config.example.json` shows every key.

## Classifier from omp's judge models

omp lists System One classifiers as `judge` models, e.g. `omp models --kind judge` or the Roles view in `/model`. The router sends its request through `omp auth-gateway stdio`, a child process using the same binary. omp then does the rest the same way it does for its own judgments:
- resolves the selector,
- uses omp's credentials and your `models.yml`,
- applies `retry.fallbackChains`,
- converts the System One request for each judgment API: TypeSafe Jev, OpenRouter Decisions, OpenAI Decisions, Gemini Decisions, Workers AI and others.

`evaluator.omp.model` is a list of omp `--model` selectors, tried in order:
- `"@judge"` (the default) uses the `modelRoles.judge` role. When that role is unset, it uses omp's built-in default judge.
- `"provider/id"` names a specific judge model, e.g. `"typesafe/jev-latest"`.

The gateway child starts on the first classification. That takes about 1.3 s, and the startup counts against `evaluator.omp.timeoutMs`. Each request after that takes milliseconds plus the judge's own latency. The child uses roughly 300 MB of memory and stops when the session ends. Once a judge has answered, later sessions in the same omp process start the child at session start.

If omp has no usable judge (no credential, no matching model, or the child does not start or report ready in time), the router stops the child and skips `omp` for 5 minutes. `/router reload` retries right away. A machine without a judge therefore never keeps the child running.

You can also use any self-hosted System One server. Declare it as a judge provider in `~/.omp/agent/models.yml`; omp then treats it like any other judge:

```yaml
providers:
  my-judge:
    baseUrl: http://127.0.0.1:8000    # judgments go to {baseUrl}/v1/systemone
    api: typesafe
    apiKey: MY_JUDGE_KEY               # any non-empty env var if the server ignores it
    models:
      - id: my-model
```

Then set `modelRoles.judge: my-judge/my-model` in config.yml, or `evaluator.omp.model: ["my-judge/my-model"]` in the router config.

`/router judges` lists the judge models omp holds credentials for and shows the current evaluator. Each decision logs the judge that answered as `evaluatorModel`. Whichever judge you choose receives the task excerpt described under [Privacy](#privacy), and the router does not check whether a judge is local or a cloud proxy.

How a request reaches the judge, and what happens when it cannot:

```mermaid
sequenceDiagram
    participant R as Router
    participant C as StdioGateway
    participant P as omp auth-gateway stdio (child process)
    participant J as Judge model

    R->>C: request(path, body, timeoutMs)
    opt no child is running
        C->>P: spawn, with BUN_BE_BUN removed from its environment
        P-->>C: ready line (startup counts against timeoutMs)
    end
    C->>P: one JSON line with id, path and body
    P->>J: the System One request, translated for the judge's API
    J-->>P: answer
    P-->>C: one JSON line with id, status and body
    C-->>R: response
    alt status 401, 403 or 404 (no credential, or no matching judge model)
        R->>C: close the child
        Note over R: skip omp for 5 minutes, or until /router reload
    else the child exits, or sends a line over 4 MiB
        C-->>R: only the requests written to that child fail
    end
```

## Model selection (any provider)

Tiers are listed in ascending capability. Each tier's `model` is one candidate or an ordered list of candidates. The first candidate that resolves to an authenticated model wins:

- `"auto"` picks from the omp model pool (`ctx.models.list()`).
- `"provider/id"`, a bare id, or a role alias such as `"@slow"` uses the same resolution as `--model`.

How the pool is built for `auto`:
1. Start from every authenticated model.
2. Filter it with `models.include`, `models.exclude`, and `models.maxCost`. Globs match `provider/id`; cost is input + output USD per 1M tokens.
3. When `latestOnly` is on, keep only the newest revision of each model family.
4. Rank the rest by price. Models of the same price are ranked by the parameter count in their id when both name one (`…-9b` below `…-35b`), then by revision and context window.

By default (`select.prefer: "position"`), tiers are spread evenly across that ranking. The lowest tier gets the cheapest model, which is often a free local one. The highest tier gets the most capable model. Models that cost the same (several free local models, or a flat-rate plan) are still spread across the tiers. A model that is listed twice, as a local file path and as its alias, counts once, and the alias is used. With equal prices and no size in the names the router has nothing to rank by, so pin those tiers by hand. Per-tier `select` narrows the choice: `include`, `exclude`, `minContext`, `maxCost`, `requireReasoning`, and `prefer` (`position`, `cheapest`, or `best`). Each tier's thinking level is clamped to the efforts its model supports. For example, `off` on a model that requires an effort becomes that model's lowest effort.

Candidates are also checked against the turn itself. A model is skipped, and the next candidate or nearest pool model is used, in two cases:
- the current context plus the prompt would fill more than 75% of the model's window, because switching would force omp to compact history first;
- the prompt has images and the model takes only text.

If no candidate fits, the current model is kept.

`/router models` opens an interactive editor in the TUI, laid out like omp's `/model` selector: tiers and settings groups on the left, the selected group's settings on the right. Every change is written to your config file at once and takes effect immediately.

| Where | Keys |
|---|---|
| Section list | `↑/↓` move, `⏎`/`→` open, `⎋` or `q` close |
| Settings | `↑/↓` item, `←/→` adjust, `⏎` change, `⌫` reset to default, `⎋` back |
| Model picker (tier → Model) | type to search, `⏎` pin the model, `Tab` add or remove a fallback, `⎋` back |

`⎋` always goes back exactly one level (picker → settings → section list → closed), so three presses close the editor from anywhere; `←` also backs out of a setting that has nothing to adjust, `⌫` backs out of an empty search, and `Ctrl+C` closes at once. The title bar shows where you are, and clicking it goes back one level. Keys are read in the encodings terminals commonly use: plain bytes, the kitty keyboard protocol (with release events), xterm `modifyOtherKeys` and bracketed paste. Alt/Super chords are ignored. Narrow terminals show one pane at a time. The navigation is a pure state machine (`configfsm.ts`) covered by seeded random key-sequence tests.

Mouse: click a tier or settings group to open it; click a setting to change it (toggles flip, lists cycle, numbers step up, `Model`/`Criteria` open their editor); right-click steps a number or list back; click a picker entry to pin it; the wheel moves the cursor. Clicking another section always leaves a picker or editor. Clicks need `tui.mouse`-style reporting, which the panel requests while it is open; terminals without it keep the keyboard.

Undo: `u` (or `Ctrl+Z`, which also works inside the picker and text editors, or a click on the `↶ undo` button in the footer) reverts the latest change made in this editor session, repeatedly back to where you opened it. It restores the config file and, for tier renames and deletes, the learned stats. Changes made before opening the editor, or by `/router config`, are not part of the history, and there is no redo.

Tiers: the **+ New tier** entry creates one (letters, digits, `-`, `_`; unique; added as the most capable, with `auto` and a placeholder criteria you then edit). On a tier's page, **Name** renames it, **Rank** (`←/→`) moves it down or up the capability order, and **Delete** asks for confirmation (the router keeps at least two tiers). Renaming or deleting repoints `routing.defaultTier` and the subagent mappings that use the tier (a deleted tier's users move to the neighbour that takes its place) and carries or drops its learned bias and gate; past decision-log entries keep the old name.

If a change cannot be saved (the config file is not valid JSON, or cannot be written), the panel says `not saved: …` and stays open; fix the file and carry on. If omp cannot list its judge models, the Judge section shows the error, and `⏎` on that row asks again.

```mermaid
sequenceDiagram
    actor U as You
    participant V as Panel (ConfigUi)
    participant M as Navigation state machine
    participant A as Autorouter.applyChange
    participant D as config.json

    U->>V: a key, a paste or a mouse report
    V->>M: reduce(state, key, what is on screen)
    M-->>V: next state and effects (change, undo, close)
    alt change
        V->>A: apply(change)
        A->>A: validate, and refuse a change that would discard a section
        A->>D: write (atomic, symlink and file mode kept)
        A->>A: reload, push an undo snapshot
        A-->>V: any warning, shown in the panel
    else undo
        V->>A: undo()
        A->>D: restore the previous file and the learning stats a rename or delete moved
    end
    V->>V: draw the panel from the new configuration
```

Per tier you can edit the criteria text the judge reads (`⏎` on Criteria opens a one-line editor: type, `←/→`/`Home`/`End` move, `⌃U` clears, `⏎` saves, `⎋` cancels; `⌫` on the row restores the default), and pick the model chain (`auto`, `@role`, any authenticated model, ordered fallbacks), thinking level, `prefer`, max cost, min context and required reasoning. The settings groups cover the pool (latest only, clamp thinking, max cost, per-provider include/exclude), the judge (from the judges omp can use, plus timeout), routing policy and learning. The first edit of a tier writes all tiers to the file. Add or rename tiers by editing the file. Outside the TUI, and with `/router models list`, the command prints the ranked pool and the model each tier resolves to.

> With the default all-`auto` tiers, `complex` resolves to the most expensive reasoning model you have authenticated.
>
> To cap only that tier, set a per-tier limit, e.g. `select: { maxCost: 30, prefer: "best" }` on `complex`, or pin it with `model: ["anthropic/claude-opus-5-5", "auto"]`.
>
> `models.maxCost` shrinks the whole pool instead. Because `position` spreads the tiers across whatever pool remains, the other tiers move too. On a pool of `qwen4, haiku-5-5, sonnet-5-5, opus-5-5, mythos-5-2, fable-5-2`, a cap of 30 sends `standard` from sonnet-5-5 down to haiku-5-5. Authenticating or removing a provider shifts `position` picks the same way. Run `/router models` after any such change.

## Routing flow

- In the interactive TUI and RPC, `input` triggers routing. In print and ACP modes, `before_agent_start` triggers it. A prompt routed by both is deduplicated within `dedupeMs`.
- These prompts are never classified: slash commands, `!` and `$` shell prompts, prompts matching `skipPatterns` (regular expressions tested against the first 4000 characters; a pattern that repeats a repeated group, such as `(a+)+`, is refused), and subagent sessions. A steer or follow-up typed while the agent is streaming is not classified either, including when its queued batch is later dequeued (unless `routeWhileStreaming` is set).
- If the classifier fails, the `onUnavailable` setting applies: `keep` (default) or switch to `defaultTier`. If confidence falls below the gate, the `onUncertain` setting applies: `default` (the default; switches to `defaultTier`), `keep`, or `escalate` one tier.
- Per-session state resets when the session changes (`/new`, resume, switch).
- Every decision is appended to `decisions.jsonl` and recorded as an `omp-autorouter.decision` session entry.

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant O as omp
    participant R as Router (this extension)
    participant G as omp auth-gateway
    participant J as Judge model

    U->>O: submit a prompt
    O->>R: input event
    alt the agent is streaming (a steer or follow-up)
        R-->>O: not routed, remembered so its dequeued batch is not routed either
    else slash command, shell prompt, skipPattern, too short, or a duplicate
        R-->>O: not routed
    else routable
        R->>R: detect an override (model changed by hand since the last routed turn)
        R->>R: build the state: prompt and recent history, redacted and size-bounded
        alt answer in the cache
            R->>R: reuse the classification
        else
            R->>G: POST /v1/systemone with selectors, state and questions
            G->>J: judgment request
            J-->>G: choice and probabilities
            G-->>R: answer
        end
        R->>R: apply learned bias and gates, minConfidence and the onUncertain policy
        R->>R: resolve the tier: candidates, auto pick, fit check, open circuits skipped
        alt dry run
            R->>R: record what would happen, change nothing
        else live
            R->>O: setModel and setThinkingLevel
        end
        R->>R: append the decision to decisions.jsonl and to the session
    end
    O->>O: run the turn
    O->>R: auto_retry_start, retry_fallback_applied, agent_end
    R->>R: record the outcome (see Learning and Circuit breaker)
```

If the session changes while the judge is still thinking (`/new`, resume, switch), the answer belongs to a session that is gone and is dropped:

```mermaid
sequenceDiagram
    participant R as Router.route
    participant G as Gateway
    participant S as Session events

    R->>R: note the session epoch (7)
    R->>G: classify
    S->>R: session changed: syncSession, epoch becomes 8
    Note over R: pending outcome, last decision and skipped steers cleared<br/>/router off and /router dryrun reset
    G-->>R: answer arrives
    R->>R: epoch differs, so drop it: no model switch, nothing logged
```

### Dry run

Set `routing.dryRun: true` (or run `/router dryrun on` for the current session) to see what the router would do without letting it act. Every prompt is still classified and logged, the chip shows the tier with a dim `dry`, and `/router status`, `/router log` and `/router explain` mark the decision as `⊘ would switch to …`. Models and thinking are never changed, so nothing is learned from those turns and `/router good|bad` has nothing to rate. With `routing.notify` on you get a "would switch" notification instead of a switch. Subagent mappings are not applied either. Turn it off with `/router dryrun off`; the `/router models` editor has a Dry run toggle under Policy.

### Circuit breaker

A model that keeps failing right after the router switched to it is taken out of rotation. The router counts a failure when omp retries or falls back while the session is still on the model the router picked (after a manual `/model` switch the failure is not blamed on it) and when a model switch is refused. `circuitBreaker.failureThreshold` failures in a row (default 3) open the circuit for `circuitBreaker.cooldownMs` (default 2 minutes). While a circuit is open, a tier skips that model: it uses its next candidate, or for `auto` the nearest model in the pool, without moving the other tiers. After the cooldown the circuit is half-open and the next switch to the model is a trial: a clean turn closes the circuit, a failure reopens it. A turn that ends in an error also counts (a user abort or a length cut-off does not). A notification tells you when a circuit opens. `/router breaker` shows the state of every model with failures on record, `/router breaker reset [provider/model]` closes circuits early, and `circuitBreaker.enabled: false` turns the feature off. The state is in memory and starts fresh with each omp process.

```mermaid
sequenceDiagram
    participant R as Router
    participant B as Circuit breaker
    participant O as omp

    R->>O: switch to model M for this turn
    O->>R: auto_retry_start, a fallback away from M, or a turn that ends in an error
    R->>R: is the session still on M? (a manual /model switch means the failure is not the router's)
    R->>B: failure(M)
    Note over B: failureThreshold failures in a row open the circuit for cooldownMs
    R->>R: next prompt: tier resolution skips M for its next candidate or the nearest pool model
    Note over B: cooldown over, the circuit is half-open
    R->>O: the next switch to M is a trial
    alt clean turn
        O->>R: agent_end
        R->>B: success(M) closes the circuit
    else it fails again
        R->>B: failure(M) reopens it with a fresh cooldown
    end
```

### Subagents: a model per step

The router classifies the prompts you type. In a long autonomous run there is one prompt and then many turns, so every turn stays on the model that prompt picked. To route the steps of a run, have the main agent split the work into `task` subagents and let the router pick a model for each one.

Set `routing.routeSubagents.enabled: true`, then either map subagents to tiers by hand or let the judge classify them:

| Setting | Effect |
|---|---|
| `byAgentName: { "explore": "simple" }` | Every spawn of that agent definition gets the tier's model (or a `provider/id`, or a `@role`). |
| `byRole: { "task": "standard" }` | Same, keyed by the model role the spawn came from. |
| `classify: true` | A spawn with no mapping is classified on its own assignment, and gets that tier's model. omp's spawn hook takes a model only, so the tier's thinking level is not applied to the child. |

How `classify` works:
- When the agent calls the `task` tool, the router keeps each item's assignment (the batch's shared `context`, then the item's `task`). When omp spawns that item's subagent (`before_subagent_spawn`), the assignment is sent to the judge on its own, without the parent's history, because the child starts with a fresh context. The fit check uses the assignment's size, not the parent's context.
- Mappings win over classification. A spawn the caller pinned to a model (no model role) and a spawn with no known assignment (for example an eval `agent()` call) are left unchanged.
- The decision is logged with trigger `subagent:<agent>` and shows in `/router log`. It does not replace the session's last decision, so `/router good|bad` still rates what you asked for. A dry run classifies and logs without changing the spawn.
- If the judge is unavailable, `routing.onUnavailable` applies as for prompts.

omp 19.4 sends the agent name as a string in `before_subagent_spawn`; earlier releases of this extension read it as an object, so `byAgentName` never matched there.

### Config validation

A setting the router does not know (usually a typo such as `routing.minConfidance`) is reported as a config warning, with a "did you mean" suggestion, instead of silently keeping its default. Warnings show in `/router status`, after `/router reload` and after `/router config set`. List items (`tiers`) are checked against the tier shape; the subagent mapping tables accept any key.

### `/router explain`

`/router explain [id]` shows one decision in full: the judge and its probability bars, the learned bias and gates that applied, the policy outcome in words, the tier's candidate models with the reason each was accepted or rejected (including `circuit open`), the result, and the rewards the decision received. With no argument it explains the last decision; otherwise pass any unique part of an id from `/router log`.

### `/router status`

A sectioned report drawn with your theme's colors: evaluator, session model, one row per tier (resolved model, thinking, price, learned bias and gate, with raised gates and negative outcomes highlighted), policy, last decision with a confidence meter, file paths and config warnings. Tier colors match the status-line chip. Outside the TUI, or if the renderer is unavailable, the same report is shown as plain text.

### Status line chip

The router shows itself as one segment inside omp's existing status line, right after the model:

```
π > ◔ Qwen4-35B-A3B (local) > ◈ simple ▰▰▰▰ > 🗑 ~/project …
```

- **Colors:** the tier name and icon use omp's thinking-level colors from your theme, so they follow theme changes. With three tiers that is `thinkingLow` for the lowest, `thinkingHigh` for the middle and `thinkingXhigh` for the highest.
- **Confidence:** the meter shows classifier confidence in four cells.
- **Other states:**
  - `◈ router` (muted): no decision yet.
  - `◈ ⋯`: classifying.
  - `standard?` (warning color): confidence was below the gate, so a fallback policy applied.
  - `↺`: the answer came from the cache.
  - `◈ router offline` (error color): no classifier answered.
  - `◈ router off`: switched off with `/router off`.
- **ASCII:** with omp's `ascii` symbol preset the chip falls back to ASCII glyphs.

To place the chip inline, the extension re-expresses your active status-line preset as `custom` with omp's `status` segment inserted after `model`. Your preset's segments and segment options are kept, and the separate footer row for extension statuses is turned off. These are runtime overrides applied while the extension loads. They are never written to your settings, and they're skipped when routing is disabled in the config or with `OMP_AUTOROUTER_DISABLED`. If your layout already contains `status`, it is left as is. Other extensions' statuses also move into that inline segment, because the footer row is shared. If omp's preset table can't be read for a built-in preset, nothing is changed, and the chip stays on the footer row instead of being guessed into a rebuilt bar.

## Learning

Each tier has two parameters:
- `bias`: a log-odds shift added to the classifier distribution.
- `gate`: a minimum confidence.

Quality signals update them, but only after `minSamples` outcomes for that tier. Biases are re-centered so their mean stays at 0.

| Signal | Reward |
|---|---|
| `/router good` / `/router bad [note]` | +1 / −1 |
| You switch models by hand after a routed turn | −`overrideNegativeWeight` |
| The provider auto-retries during the routed turn | −`retryNegativeWeight`, recorded in stats only: a retry is a provider problem, which the [circuit breaker](#circuit-breaker) handles |
| The turn ends with neither of the above | +`autoPositiveWeight`: never moves bias, and lowers a raised gate a little (`gateLr`·weight/2) |

Penalties raise a tier's gate and clean turns let it come back down, so a gate does not stay raised forever after a few overrides. Bias only moves on the first two signals and on judge verdicts.

Several omp processes can share the state directory: each update is applied to the learning file as it is on disk at that moment, under a short lock, so they do not overwrite each other. If you used a version before this change, run `/router learn rebuild` once: it replays the outcome log under the current rules and drops any drift that provider retries caused.

```mermaid
sequenceDiagram
    actor U as You
    participant R as Router
    participant L as decisions.jsonl
    participant F as learning.json
    participant J as Judge model

    U->>R: /router good or bad (or switch the model by hand after a routed turn)
    R->>L: append the outcome (tier, reward, source)
    R->>F: lock, re-read the file, apply the reward, write, unlock
    Note over F: once a tier has minSamples outcomes, bias moves by lr times the reward<br/>negatives raise the gate, clean turns only lower a raised gate, retries are statistics only
    R->>R: the next prompt is judged with the new bias and gates
    opt learning.judgeScoring is on
        R->>J: ask whether the routed answer was adequate
        J-->>R: adequate, insufficient or overkill
        R->>F: shift bias up or down one tier, or decay the gate
    end
```

### Judge scoring (opt-in)

Set `learning.judgeScoring: true` (default `false`) to have the omp judge model score each routed answer, which gives the learner an automatic quality signal. After a routed turn ends, the router sends the judge the redacted prompt and the final answer (up to `judgeAnswerChars`, default 3000) and asks for one verdict:

| Verdict | Logged reward | Effect |
|---|---|---|
| `insufficient` (wrong, incomplete, needed a stronger tier) | −`judgeWeight` (default 0.5) | bias moves from the routed tier to the tier above |
| `overkill` (trivial task, a much simpler tier would do) | −`judgeWeight` | bias moves from the routed tier to the tier below |
| `adequate` | +0.2·`judgeWeight` | lowers the routed tier's gate only; never moves bias |

Verdicts never raise a gate, so judge noise can't push gates toward `maxGate`; only `/router bad` and manual overrides do that (provider retries are statistics only). On the top tier `insufficient`, and on the bottom tier `overkill`, have no neighbour to shift to and are only counted in the stats.

Details:
- **Cost and privacy:** this adds one judge call per routed turn, in the background (it never delays the turn). The prompt and answer excerpts go to whichever judge you configured under `evaluator.omp.model`.
- **Requirements:** it needs a usable omp judge. Without a usable judge, scoring is silently skipped and the error appears in `/router status`.
- **Where it shows up:** outcomes are logged as `judge_insufficient`, `judge_overkill` and `judge_ok`, with the judge model as the note. `/router learn rebuild` replays them like any other signal.
- **Short runs:** at shutdown the router waits up to 1.5 s for scoring already under way, so `omp -p` runs record it too. A scoring call that takes longer is dropped.
- **Limitation:** the verdict is a model's opinion of the answer text only. It doesn't see tool results or test runs, so treat it as a noisy signal.

A clean turn does not move bias, but it lets a raised gate decay a little (`gateLr`·weight/2). It happens on every turn of whichever tier is used most, so letting it count would push routing toward that tier regardless of quality.

Outcomes are logged next to decisions. `/router learn rebuild` replays them deterministically after you change any learning setting. `exploreRate` turns on epsilon-greedy routing to neighbor tiers; the default is off.

## Verification

Clean turns, overrides and judge verdicts are opinions about a turn. Tests, lint and a build are not. With `verify` on, the router runs your checks when the main agent is about to stop, and uses the result in three ways:

1. **The run continues until the checks pass.** A failure is handed back to the agent (through omp's `session_stop` hook) with the failing command and the tail of its output, and the agent keeps working. This repeats up to `verify.maxAttempts` passes per prompt; after the last failure the agent is allowed to stop and you get a warning.
2. **The tier learns from it.** A failure is logged as `verify_fail` against the decision's tier and moves bias toward the tier above (like a judge's `insufficient`). A pass is logged as `verify_pass` and only lowers the tier's gate, so the busiest tier cannot ratchet from passes. Neither raises a gate. The weight is `learning.verifyWeight` (default 0.5); `/router learn rebuild` replays these outcomes like any other.
3. **Repeated failures move the run up a tier.** After `verify.escalateAfter` failures (default 2; 0 turns it off) the session switches to the next tier's model before the next attempt. The switch is logged as a decision with trigger `verify` and reason `escalate:verify_fail <from>→<to>`, later results are credited to it, and the next prompt does not count it as a manual override. On the top tier there is nothing to escalate to, so the agent just tries again.

```json
"verify": {
  "enabled": true,
  "commands": ["bun test", "bunx tsc --noEmit"],
  "timeoutMs": 600000,
  "maxAttempts": 3,
  "escalateAfter": 2,
  "onlyAfterEdits": true,
  "outputChars": 4000
}
```

Details:
- **Commands** run in order with `sh -c` in the session's working directory, each with `timeoutMs`. The first failure (non-zero exit or timeout) ends the pass.
- **When it runs:** only after a routed prompt (not in a dry run), and with `onlyAfterEdits` (the default) only when the run changed files since the last pass: a successful `edit`, `write`, `ast_edit`, `resolve` or `task` result. A question answered without edits stops normally. Set `onlyAfterEdits: false` to check every stop.
- **Subagents** are not verified on their own; the main agent's stop covers the work they did.
- omp caps hook continuations per prompt (8 in 19.4), so `maxAttempts` above that has no effect.
- The continuation starts with `[autorouter verify]`. A prompt carrying that marker is never classified, so a continuation can't reset the run it checks.

## Long-running tasks

Open models drift on long runs in ways a frontier harness hides: they don't converge on a review, lose the plan after a compaction, or keep editing past a working state. The router can't fix the model, but it can make each step small, cheap to hand over and checked. A setup that puts the pieces together:

- **Plan in the main session, execute in subagents.** Ask the main agent to keep the plan in omp's `todo` list and to hand each step to a `task` subagent. Each step then starts from the plan and its own assignment instead of a long inherited context, and with `routing.routeSubagents.classify` each step gets the model its tier calls for.
- **Describe tiers by role, and say what each model is bad at.** The judge only knows what the criteria say. "Exploration, search, reading code and images, mechanical edits" is easier to classify against than "simple". If a model is known to be weak at something (UI work, very long horizons), say so in the criteria of the tier that uses it, so that work goes elsewhere.
- **Turn on `verify`** with the repository's real checks, so a step is done when the checks pass, not when the model says so, and the learner gets an objective signal.
- **Use omp's own guards:** a strong model in the `advisor` role reviews every turn of the main agent; `checkpoint`/`rewind` keep exploration out of the main context; TTSR rules can stop a known loop pattern (for example re-reading the same file) the moment it appears.

An example with three open models. The model ids are placeholders; use the ones `omp models` lists for your providers, and benchmark before trusting the split:

```json
"tiers": [
  { "name": "explore", "model": ["<provider>/qwen3.8-flash"], "thinking": "low",
    "criteria": "Read-only or mechanical work: searching and summarizing code, reading logs or screenshots, renames, formatting, small single-file edits with an obvious path." },
  { "name": "build", "model": ["<provider>/ergo"], "thinking": "medium",
    "criteria": "One bounded coding step with a clear goal and tests to check it: implement a function, fix a located bug, write tests. Not UI or visual work, not open-ended investigation." },
  { "name": "plan", "model": ["<provider>/deepseek-v4.1-flash"], "thinking": "high",
    "criteria": "Planning and judgment: splitting a goal into steps, unknown root causes, architecture, reviewing a diff, anything that spans many files or needs the whole picture." }
],
"routing": { "defaultTier": "build", "routeSubagents": { "enabled": true, "classify": true } },
"verify": { "enabled": true, "commands": ["make test"] }
```

## Backtesting

- `/router backtest` (live and corpus modes call the judge once per item, up to `backtest.maxLive` items, so they can take a while) replays the logged classifier outputs under the current config and learned parameters. It reports agreement, the tier distribution before and after, how many negative-outcome decisions would now route differently (likely fixes), and how many positive-outcome decisions would change (regression risk).
- `--live` re-classifies logged excerpts. This needs `logging.promptExcerpts: true`, which is off by default because it stores redacted prompt text.
- `--corpus` scores `corpus.jsonl` in the state dir. Each line is `{"prompt": "...", "expected": "complex"}`. The report includes accuracy and a confusion matrix.

Reports are written to the state dir as markdown.

## Privacy

What leaves the machine, and where it is stored:

- **To the judge, on every routed prompt:** the prompt, the session's first user message and up to `evaluator.historyMessages` (default 6) recent user and assistant messages, each cut to an excerpt, plus the tier names and criteria. The whole request is bounded by `evaluator.omp.stateChars` (default 12,000 characters). Tool output is not included.
- **To the judge, with `learning.judgeScoring` on:** also the prompt excerpt and an excerpt of the final answer: its beginning and its end, with the middle cut out (up to `judgeAnswerChars`).
- **To the judge, with `routing.routeSubagents.classify` on:** each `task` subagent's assignment (shared context and item task), redacted and bounded the same way.
- **Verification** (`verify`) runs your commands on this machine; their output goes to the session's own model as a continuation, not to the judge. The decision log records the command and exit code only.
- **Redaction is best-effort.** Before the prompt, history and answer text above is sent to the judge or stored as an excerpt, the router replaces what it can recognise as a credential: known token formats (OpenAI, AWS, GitHub, GitLab, Slack, Stripe, Google, Hugging Face, npm, PyPI, JWTs), private key blocks, `Authorization` headers, passwords in URLs, and values assigned to names containing `password`, `secret`, `token`, `api_key` and similar (`DB_PASSWORD=…`, `"apiKey": "…"`). A secret with no telltale shape or name is not recognised, so do not rely on this for prompts that must not leave the machine; use a judge you host yourself.
- **On disk** (`decisions.jsonl` in the state directory, and as a session entry): every decision with a hash of the prompt, the session id, the judge's answer and the models involved. Prompt text is stored only with `logging.promptExcerpts: true` (off by default), redacted the same way. The log moves to `decisions.jsonl.1` once it passes `logging.maxBytes` (default 20 MB) and one older file is kept; the prompt hash is keyed with a secret stored next to it (`salt`), so it cannot be matched against hashes from elsewhere. `logging.decisions: false` stops recording decisions; feedback outcomes (tier, reward, source and your optional note) are still recorded, because learning is rebuilt from them. The note and a `setModel_failed:` reason (omp's error text) are cleaned and redacted like prompt text before they are logged.
- Whichever judge you configure receives this text; the router does not check whether it is local or a cloud service.

## Commands

```
/router                      status report: evaluator, session model, tiers with learned bias/gate, policy, last decision
/router models [list]        interactive model & settings editor (TUI); `list` prints the pool ranking + tier assignments
/router judges               omp judge models usable as the classifier
/router on|off               toggle routing for this session
/router reload               re-read config + learning state
/router config show [path] | set <path> <json|value> | unset <path>
/router test <prompt>        classify without switching
/router log [n]              recent decisions with rewards and ids
/router explain [id]         why one decision went the way it did (default: the last)
/router dryrun [on|off]      classify and log without ever switching models
/router breaker [reset [provider/model]]   models taken out of rotation after repeated failures
/router good|bad [note]      rate the last routing decision
/router learn [show|reset|rebuild]
/router backtest [--live] [--corpus] [--limit N]
```

## Tests

```
bun install                     # once: the development tools and omp's type declarations
bun run test                    # every test, with the time limit CI needs (30 s a test)
bun run check                   # everything CI runs: type check, lint, format check, lint-rule tests, tests, end to end, planted faults
bun test                        # the tests alone (need no install)
bun test test/editor.test.ts    # one file
bun test -t "circuit breaker"   # the tests whose name matches
bun run e2e                     # the extension in a real omp (the pinned one), with a scripted judge
bun run sandbox -- "/router status" "tier:complex design the cache"
                                # that same real omp for commands and plain prompts: prints each report, and which fake model answered
bun run mutants                 # plants 30 faults in a copy of the sources, one at a time: the tests must catch each
bun run scorecard               # the limits (type assertions, silent catches, …) and how much is checked
bun run format                  # rewrite files in Prettier's style
```

Without Bun on your `PATH`, the omp binary can act as Bun: prefix each command with `BUN_BE_BUN=1` and replace `bun` with `omp` (`BUN_BE_BUN=1 omp run check`).

The tests need no network, judge or omp session, and read nothing from your environment or your files: each test gets a directory of its own for its config file and state (`useSandbox` in `test/helpers.ts`), so they pass in any order and one file at a time. `test/properties.test.ts` holds laws tried on generated input (fast-check): a failure prints the smallest input that breaks the law and the seed that reproduces it. There is one test file per part of the router (`test/config.test.ts`, `learning.test.ts`, `models.test.ts`, `evaluator.test.ts`, `gateway.test.ts`, `editor.test.ts`, `router.test.ts`, …): the gateway tests talk to a real child process speaking the stdio protocol, the router tests drive the extension through a fake host (`mockHost` in `test/helpers.ts`) that is type-checked against the same description of omp the router itself uses (`src/host/port.ts`), and whose events are checked against omp's own event types.

`bun run sandbox` and `bun run e2e` start the omp pinned in `devDependencies` in RPC mode with this working tree as its only extension, an empty home directory, a config file and state directory of their own, and `scripts/fake-judge.ts` in place of `omp auth-gateway` (through `OMP_AUTOROUTER_GATEWAY`, a JSON array naming the command to run instead). Nothing of yours is read and no model is called: only `/router …` commands are accepted, and those never reach the agent. The judge answers by rule: `tier:<name>` in the prompt picks that tier, `confidence:<n>` sets the confidence, `--judge down` makes every request fail. `--omp omp` runs your installed omp instead of the pinned one; `--keep` leaves the directory behind for inspection.

A routed turn (a plain prompt, from the command line or `e2e/host.e2e.ts`) runs against `scripts/fake-model.ts`, an OpenAI-compatible server that the sandbox declares as provider `sandbox` (models `small` and `big`) in its own `models.yml`: omp classifies the prompt through the scripted judge, moves the session to the tier's model, calls it, and the turn is logged and learned from. Its tiers are `simple` (`sandbox/small`) and `complex` (`sandbox/big`) unless your `--config` names its own, and `bun run sandbox` prints which model each prompt was sent to and what it answered. The sandbox has no other provider, so nothing it runs can reach a real model.

[`AGENTS.md`](AGENTS.md) is the short brief for whoever changes this code, agent or person: the commands, and the few rules no check can enforce. [`docs/features.md`](docs/features.md) maps each thing the extension does to the files that hold it, the tests that cover it and a command that shows it. It is checked against the repository (`test/featuremap.test.ts`), and its commands are run by `bun run e2e`.

The sources are in four directories under `src/`, and a directory's name says what its code may depend on:

| Directory | Holds | May import |
|---|---|---|
| `src/domain` | routing logic: config schema, policy, learning, breaker, model selection, the classifier client | `src/domain`, `node:crypto` |
| `src/view` | terminal rows, reports, the status chip, the `/router models` editor | `src/view`, `src/domain` |
| `src/infra` | the state files, the config file, the judge gateway process | `src/infra`, `src/domain`, Node built-ins |
| `src/host` | the router (`router.ts`), the `/router` command (`commands.ts`), config edits (`configedit.ts`), what the router needs of omp (`port.ts`) and the wiring into omp (`extension.ts`) | everything; omp's packages as types or through `import()` |

`index.ts` at the root only re-exports the extension, because that is the path omp loads.

The static checks, all of which fail the build:

- **Type check** (`bun run typecheck`) against the omp version pinned in `package.json` (`devDependencies`), so a mismatch between what the router expects from omp and what omp provides is an error. `test/types/` holds the cases it must reject (`host-contract.ts`: mistakes against omp's API, and that omp and the fake host both fit `src/host/port.ts`; `tables.ts`: indexing or serialising a table keyed by names from files).
- **Lint** (`bun run lint`, ESLint with typescript-eslint's type-aware rules, configured in `eslint.config.js`). It enforces the table above (and no import cycles), and that only `src/infra` reads the environment, the clock and `Math.random`: everything else is handed them, so a test can fix all three and the repository's other rules. Each rule says in its message what to do instead, and `test/lint-rules.ts` proves each one fires on the form it bans and accepts the form it recommends.
- **Unused code** (`bun run unused`, knip): an export nothing imports, a file nothing reaches, or a dependency nothing uses is an error. Delete it, or drop the `export` if only its own file uses it.
- **Format** (`bun run format:check`, Prettier).

There is no list of allowed violations: every rule holds for every file.

Three facts that live in two places are checked by tests: the question the judge is asked against the digest recorded for its `RUBRIC_VERSION` (`test/rubric.test.ts`); `version` in `package.json` against the newest release in `CHANGELOG.md`; and the workflow against `package.json` (the same Bun, every step of `bun run check`, actions pinned to commits) (`test/release.test.ts`).

GitHub Actions runs all of it on every push to `master`, every `v*` tag and every pull request (`.github/workflows/test.yml`; actions are pinned to commits and Bun to 1.4.5). Installing the extension still needs no install step: the dev dependencies are only for working on it.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
