// Lint rules are the enforceable half of this repository's conventions. A rule's message is written
// for whoever trips it: what is wrong, why it matters here, and what to use instead.
// `boundaries` holds the rules that need no type information, so test/lint-rules.ts can run them on
// small examples and prove each one fires on the bad form and stays quiet on the good one.
//
// The layers (each a directory under src/, each allowed to import only what is listed):
//   src/domain  routing logic                 → src/domain, node:crypto
//   src/view    terminal rows and the editor  → src/view, src/domain
//   src/infra   files, the gateway process    → src/infra, src/domain, node:*
//   src/host    wiring into omp               → everything; omp's packages as types (or import())

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { createNodeResolver, importX } from "eslint-plugin-import-x";
import tseslint from "typescript-eslint";

const SOURCES = ["**/*.ts", "**/*.tsx"];

/**
 * Banned forms, by name. ESLint replaces a rule's options when a later block sets the same rule, so a
 * file that is exempt from one form gets the whole list again without it (see `syntax`).
 */
const BANNED_SYNTAX = {
  bareHostHandler: {
    selector: 'CallExpression[callee.object.name="pi"][callee.property.name="on"][arguments.1.callee.name!="guarded"]',
    message:
      'A handler registered with omp must never throw into omp\'s event loop, and its failures must be logged. Register it as `pi.on("event", guarded(pi, "event", handler))` (see registerAutorouter in src/host/extension.ts) and let the handler throw: do not add a try/catch of your own, and never an empty one.',
  },
  errorCast: {
    selector:
      'TSAsExpression > TSTypeReference[typeName.name="Error"], TSAsExpression > TSTypeReference[typeName.right.name="ErrnoException"]',
    message:
      "A caught value is `unknown` and need not be an Error: asserting it is one hides that. Use errorMessage(err) for its text or errorCode(err) for a Node error code (both in src/domain/textutil.ts), or narrow with `err instanceof Error`.",
  },
  literalDefault: {
    selector: 'CallExpression[callee.name="clampNum"] > ObjectExpression > Property[key.name="fallback"] > Literal',
    message:
      "clampNum's `fallback` is the setting's default, and defaults have one source: DEFAULT_CONFIG. Write `d.<section>.<setting>` (see validateConfig in src/domain/config.ts) instead of repeating the number, so the two cannot drift apart.",
  },
  inlineClamp: {
    selector:
      'CallExpression[callee.object.name="Math"][callee.property.name="max"] > CallExpression[callee.object.name="Math"][callee.property.name="min"], CallExpression[callee.object.name="Math"][callee.property.name="min"] > CallExpression[callee.object.name="Math"][callee.property.name="max"]',
    message:
      "Math.max(…, Math.min(…)) and Math.min(…, Math.max(…)) give different answers when the range is empty (an index into an empty list), and this code used both. Use clamp(value, min, max), or clampIndex(index, length) for a position in a list (src/domain/numbers.ts): `min` wins on an empty range.",
  },
  codeAsText: {
    selector:
      "CallExpression[callee.property.name=/^(startsWith|endsWith|slice|split|match|indexOf)$/]:matches([callee.object.property.name=/^(reason|source)$/], [callee.object.name=/^(reason|source)$/])",
    message:
      "A decision's reason and an outcome's source are codes, not text to take apart. parseReason(reason) gives `{ code, detail, kind }` (kind: routed, uncertain or failed); compare an OutcomeSource with `===` or in a `switch`, so a new code is a compile error where it is not handled. Both are in src/domain/codes.ts.",
  },
  jsonAsType: {
    selector:
      'TSAsExpression[typeAnnotation.type!="TSUnknownKeyword"] > CallExpression[callee.object.name="JSON"][callee.property.name="parse"]',
    message:
      "JSON.parse returns data nobody has checked; `as T` makes the compiler believe a file. Give it to a parser instead: parseLogRecord or parseCorpusItem (src/domain/records.ts), parseLearning (src/domain/learning.ts), validateConfig (src/domain/config.ts), or isRecord and field checks. Store.readJsonl(name, parse) takes the parser as an argument.",
  },
  doubleAssertion: {
    selector: 'TSAsExpression > TSAsExpression[typeAnnotation.type="TSUnknownKeyword"]',
    message:
      "`as unknown as T` tells the compiler to stop checking. If the value comes from the host, describe what is needed of it as a type the real object fits (RouterHost, RouterContext in src/host/port.ts): then omp's object and a test's fake both pass without a cast. If it comes from a file, give it to a parser (src/domain/records.ts).",
  },
  manyParams: {
    selector: ":function[params.length>4]",
    message:
      "More than four positional parameters: a caller cannot see which is which, two of the same type swap without an error, and skipping one means writing `undefined`. Keep what the function is about positional and take the rest as one named object, as resolveTier does with `opts` (src/domain/models.ts) and applyReward with the outcome (src/domain/learning.ts).",
  },
};

/** Banned only where terminal rows are drawn. */
const BANNED_IN_VIEWS = {
  stringPad: {
    selector: "CallExpression[callee.property.name=/^pad(End|Start)$/]",
    message:
      "A terminal cell is not a character: CJK and emoji take two cells and combining marks none, so String.padEnd/padStart misalign rows. Use pad(text, width) or padLeft(text, width) from src/view/report.ts, which count cells; repeat a fill glyph with `.repeat()`.",
  },
  lengthAsWidth: {
    selector:
      'CallExpression[callee.object.name="Math"][callee.property.name="max"] > SpreadElement > CallExpression[callee.property.name="map"] > ArrowFunctionExpression > MemberExpression.body[property.name="length"]',
    message:
      "A column is as wide as its widest text in terminal cells, not in UTF-16 units: `.length` is wrong for CJK, emoji and combining marks. Measure with cells(text) from src/view/report.ts: `Math.max(...items.map((x) => cells(x.name)))`.",
  },
};

/** Banned outside src/infra: the real clock and the real dice. */
const BANNED_AMBIENT = {
  ambientTime: {
    selector:
      'MemberExpression[object.name="Date"][property.name="now"], NewExpression[callee.name="Date"][arguments.length=0]',
    message:
      "The clock is passed in, so tests and replays are deterministic. Take `now: () => number` as an argument (as CircuitBreaker and SystemOneClient do), or call `this.now()` in the Autorouter; build a date with `new Date(now())`. Only src/infra reads the real clock (src/infra/system.ts).",
  },
  ambientRandom: {
    selector: 'MemberExpression[object.name="Math"][property.name="random"]',
    message:
      "Randomness is passed in, so tests and replays are deterministic. Take `rng: () => number` as an argument (as select does in src/domain/policy.ts), or call `this.random()` in the Autorouter. Only src/infra/system.ts reads the real one.",
  },
};

/** Banned in tests. */
const BANNED_IN_TESTS = {
  timer: {
    selector: 'CallExpression[callee.name="setTimeout"]',
    message:
      "A test that waits on a timer is slow when it passes and fails when the machine is busy. Wait for the thing itself: `await flush()` (test/helpers.ts) runs everything that is already settled; for time passing, give the router a clock (`new Autorouter(pi, { now })`) and move it.",
  },
};

/**
 * The `no-restricted-syntax` setting for `forms`, leaving out the named ones.
 * @param {Record<string, { selector: string; message: string }>} forms
 * @param {string[]} except
 * @returns {import("eslint").Linter.RuleEntry}
 */
function syntax(forms, ...except) {
  return [
    "error",
    ...Object.entries(forms)
      .filter(([name]) => !except.includes(name))
      .map(([, form]) => form),
  ];
}

/** Import patterns, by name; `imports` builds the rule setting for a layer from the ones that apply to it. */
const IMPORTS = {
  ompAsValue: {
    group: ["@oh-my-pi/*", "@oh-my-pi/*/**"],
    allowTypeImports: true,
    message:
      "omp's packages exist only inside a running omp: a runtime import here stops this module, and every test that loads it, from loading anywhere else. Import what you need as a type (`import type { … }`). Code that needs omp at runtime goes behind a dynamic `import()` (see weaveStatusSegment in src/host/extension.ts) or into src/host/configview.tsx.",
  },
  ompAtAll: {
    group: ["@oh-my-pi/*", "@oh-my-pi/*/**"],
    message:
      "Only src/host knows omp, even as a type. This layer says what it needs with an interface of its own (CatalogModel in src/domain/models.ts, GatewayTransport in src/domain/transport.ts, ChipTheme in src/view/report.ts) and src/host passes omp's objects in; the type check proves they fit.",
  },
  configview: {
    group: ["**/configview.tsx"],
    allowTypeImports: true,
    message:
      "configview.tsx needs omp's JSX runtime, which only exists inside omp. Load it with a dynamic `import()` and handle its absence, as RouterCommands.configure does in src/host/commands.ts.",
  },
  host: {
    group: ["**/host/**"],
    message:
      "src/host wires the router into omp and depends on every other layer; nothing depends on it. Move what you need into the layer that owns it, or have src/host pass it in.",
  },
  infra: {
    group: ["**/infra/**"],
    message:
      "src/infra does the I/O (the state files, the config file, the gateway process). src/domain and src/view never reach for it: they receive data, or an interface such as GatewayTransport (src/domain/transport.ts), from src/host.",
  },
  view: {
    group: ["**/view/**"],
    message:
      "src/view turns data into terminal rows. Routing logic and I/O do not depend on how things are drawn: return data and let src/host hand it to a view.",
  },
  nodeIo: {
    group: ["node:*", "!node:crypto", "fs", "fs/*", "path", "os", "child_process"],
    message:
      "This layer does no I/O: no files, no processes, no environment. Put the I/O in src/infra and pass its result (or an interface to it) in. `node:crypto` is the one built-in allowed here, for hashing.",
  },
};

/**
 * @param {Array<keyof typeof IMPORTS>} names
 * @returns {import("eslint").Linter.RuleEntry}
 */
function imports(...names) {
  return ["error", { patterns: names.map((name) => IMPORTS[name]) }];
}

const AMBIENT_PROCESS = [
  "error",
  {
    name: "process",
    message:
      "`process` (env, pid, argv) is ambient state. Outside src/infra, code takes what it needs as arguments; the environment is read in src/infra (configfile.ts for paths and switches, gateway.ts for the child process).",
  },
];

/** Comments that switch a check off for the code under them. */
const SWITCH_OFF = /eslint-disable|eslint-enable|@ts-ignore|@ts-nocheck|@ts-expect-error|prettier-ignore/;

/**
 * A rule refusing the comments that switch a check off, except the `allowed` ones. It reads comments,
 * which `no-restricted-syntax` does not see.
 * @param {string[]} allowed
 * @returns {import("eslint").Rule.RuleModule}
 */
const noSwitchOff = (allowed) => ({
  meta: {
    type: "problem",
    schema: [],
    messages: {
      switchedOff:
        '`{{found}}` switches a check off for the code under it, and no check here has exceptions (ESLint ignores the comment anyway: noInlineConfig). Fix what the check reports. If the check itself is wrong, change it in its own PR, with the case that shows it: a lint rule in eslint.config.js and test/lint-rules.ts, a type rule in tsconfig.json. See AGENTS.md, "When a check fails".',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const found = SWITCH_OFF.exec(comment.value)?.[0];
          if (found && !allowed.includes(found) && comment.loc)
            context.report({ loc: comment.loc, messageId: "switchedOff", data: { found } });
        }
      },
    };
  },
});

/** This repository's own rules, where ESLint's cannot say it. */
const local = {
  rules: {
    "no-switch-off": noSwitchOff([]),
    "no-switch-off-but-expected-errors": noSwitchOff(["@ts-expect-error"]),
  },
};

/** @type {import("eslint").Linter.Config[]} */
export const boundaries = [
  {
    files: SOURCES,
    rules: {
      "@typescript-eslint/no-restricted-imports": imports("ompAsValue", "configview"),
      "no-restricted-syntax": syntax(BANNED_SYNTAX),
    },
  },
  {
    // Two modules that import each other at runtime have no order to load, read or change them in.
    // (Type-only imports vanish at runtime and are not followed.)
    files: SOURCES,
    plugins: { "import-x": importX },
    settings: {
      "import-x/parsers": { "@typescript-eslint/parser": [".ts", ".tsx"] },
      "import-x/resolver-next": [createNodeResolver({ extensions: [".ts", ".tsx", ".js"] })],
    },
    rules: { "import-x/no-cycle": "error" },
  },
  {
    files: ["src/domain/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports("ompAtAll", "host", "infra", "view", "nodeIo"),
      "no-restricted-globals": AMBIENT_PROCESS,
      "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_AMBIENT }),
    },
  },
  {
    files: ["src/view/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports("ompAtAll", "host", "infra", "nodeIo"),
      "no-restricted-globals": AMBIENT_PROCESS,
      "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_AMBIENT, ...BANNED_IN_VIEWS }),
    },
  },
  {
    files: ["src/infra/**"],
    rules: { "@typescript-eslint/no-restricted-imports": imports("ompAtAll", "host", "view") },
  },
  {
    // The environment is read by src/infra (configfile.ts, gateway.ts); the host passes the results on.
    files: ["src/host/**"],
    rules: {
      "no-restricted-globals": AMBIENT_PROCESS,
      "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_AMBIENT }),
    },
  },
  {
    // The one module that runs only inside omp: it is reached through import() and may use the JSX runtime.
    files: ["src/host/configview.tsx"],
    rules: { "@typescript-eslint/no-restricted-imports": "off" },
  },
  {
    // Where clamp itself is written.
    files: ["src/domain/numbers.ts"],
    rules: { "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_AMBIENT }, "inlineClamp") },
  },
  {
    // Where the log's codes are written and read.
    files: ["src/domain/codes.ts"],
    rules: { "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_AMBIENT }, "codeAsText") },
  },
  {
    files: ["test/**", "e2e/**"],
    // Tests hand the code deliberately malformed values, which takes a double assertion.
    rules: { "no-restricted-syntax": syntax({ ...BANNED_SYNTAX, ...BANNED_IN_TESTS }, "doubleAssertion") },
  },
  {
    files: SOURCES,
    plugins: { local },
    linterOptions: { noInlineConfig: true },
    rules: { "local/no-switch-off": "error" },
  },
  {
    // A type test is made of lines that must not compile: each `@ts-expect-error` fails the type check
    // the day its line becomes valid.
    files: ["test/types/**"],
    rules: { "local/no-switch-off": "off", "local/no-switch-off-but-expected-errors": "error" },
  },
];

export default defineConfig(
  // test/lint-fixtures holds deliberately bad files that test/lint-rules.ts lints on purpose.
  { ignores: ["node_modules/", "test/lint-fixtures/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { noInlineConfig: true },
    rules: {
      // This code parses terminal input and scrubs control characters out of untrusted text: matching them is the point.
      "no-control-regex": "off",
      eqeqeq: "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrors: "all",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  ...boundaries,
);
