// Compile-time only (never imported or run): proves `bun run typecheck` rejects the mistakes that
// tables keyed by text from files invite. Each `@ts-expect-error` fails the type check if its line
// stops being an error.

import type { CorpusReport, OfflineReport } from "../../src/domain/backtest.ts";
import type { AutorouterConfig } from "../../src/domain/config.ts";
import type { LearningState } from "../../src/domain/learning.ts";
import { serializeLearning } from "../../src/domain/learning.ts";
import type { Store } from "../../src/infra/store.ts";

declare const store: Store;
declare const learning: LearningState;
declare const offline: OfflineReport;
declare const corpus: CorpusReport;
declare const name: string;

// @ts-expect-error a table keyed by names from files is a Map: indexing it (which would also find Object's own members) does not compile.
void learning.tiers[name];
// @ts-expect-error likewise for a literal name.
void learning.tiers.constructor.bias;
// @ts-expect-error and for the backtest's counters.
void offline.before[name];
// @ts-expect-error and for its confusion matrix.
void corpus.confusion[name];
// Good: a name is only ever a key.
void learning.tiers.get(name)?.bias;
void corpus.confusion.get(name)?.get(name);

// @ts-expect-error JSON.stringify writes a Map as `{}`: the state has to go through its serialiser.
store.writeJson("learning.json", learning);
// @ts-expect-error a bare Map is refused for the same reason.
store.writeJson("learning.json", learning.tiers);
// @ts-expect-error store.update needs to be told how the new document is written.
store.update("learning.json", () => learning);
// Good.
store.writeJson("learning.json", serializeLearning(learning));
store.update("learning.json", () => learning, serializeLearning);

declare const subagentRoutes: AutorouterConfig["routing"]["routeSubagents"];
// @ts-expect-error the subagent mappings are keyed by names from the config file: a Map, read with `.get`.
void subagentRoutes.byAgentName[name];
// @ts-expect-error a plain object cannot be assigned where a Map is read: the validator is what makes one.
subagentRoutes.byRole = { task: "simple" };
