// Lint rules are the enforceable half of this repository's conventions. A rule's message is written
// for whoever trips it: what is wrong, why it matters here, and what to use instead.
// `boundaries` holds the rules that need no type information, so test/lint-rules.ts can run them on
// small examples and prove each one fires on the bad form and stays quiet on the good one.

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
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
      'A handler registered with omp must never throw into omp\'s event loop, and its failures must be logged. Register it as `pi.on("event", guarded(pi, "event", handler))` (see registerAutorouter in index.ts) and let the handler throw: do not add a try/catch of your own, and never an empty one.',
  },
  errorCast: {
    selector:
      'TSAsExpression > TSTypeReference[typeName.name="Error"], TSAsExpression > TSTypeReference[typeName.right.name="ErrnoException"]',
    message:
      "A caught value is `unknown` and need not be an Error: asserting it is one hides that. Use errorMessage(err) for its text or errorCode(err) for a Node error code (both in textutil.ts), or narrow with `err instanceof Error`.",
  },
  literalDefault: {
    selector: 'CallExpression[callee.name="clampNum"] > Literal:last-child',
    message:
      "The last argument of clampNum is the setting's default, and defaults have one source: DEFAULT_CONFIG. Write `d.<section>.<setting>` (see validateConfig in config.ts) instead of repeating the number, so the two cannot drift apart.",
  },
  inlineClamp: {
    selector:
      'CallExpression[callee.object.name="Math"][callee.property.name="max"] > CallExpression[callee.object.name="Math"][callee.property.name="min"], CallExpression[callee.object.name="Math"][callee.property.name="min"] > CallExpression[callee.object.name="Math"][callee.property.name="max"]',
    message:
      "Math.max(…, Math.min(…)) and Math.min(…, Math.max(…)) give different answers when the range is empty (an index into an empty list), and this code used both. Use clamp(value, min, max), or clampIndex(index, length) for a position in a list (numbers.ts): `min` wins on an empty range.",
  },
};

/** The `no-restricted-syntax` setting with every banned form except the named ones. */
function syntax(...except) {
  return [
    "error",
    ...Object.entries(BANNED_SYNTAX)
      .filter(([name]) => !except.includes(name))
      .map(([, form]) => form),
  ];
}

/** @type {import("eslint").Linter.Config[]} */
export const boundaries = [
  {
    files: SOURCES,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@oh-my-pi/*", "@oh-my-pi/*/**"],
              allowTypeImports: true,
              message:
                "omp's packages exist only inside a running omp: a runtime import here stops this module, and every test that loads it, from loading anywhere else. Import what you need as a type (`import type { … }`). Code that needs omp at runtime goes behind a dynamic `import()` (see weaveStatusSegment in index.ts) or into configview.tsx.",
            },
            {
              group: ["./configview.tsx", "../configview.tsx"],
              allowTypeImports: true,
              message:
                "configview.tsx needs omp's JSX runtime, which only exists inside omp. Load it with a dynamic `import()` and handle its absence, as Autorouter.configure does in index.ts.",
            },
          ],
        },
      ],
      "no-restricted-syntax": syntax(),
    },
  },
  {
    // The one module that runs only inside omp: it is reached through import() and may use the JSX runtime.
    files: ["configview.tsx"],
    rules: { "@typescript-eslint/no-restricted-imports": "off" },
  },
  {
    // Where clamp itself is written.
    files: ["numbers.ts"],
    rules: { "no-restricted-syntax": syntax("inlineClamp") },
  },
];

export default defineConfig(
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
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
