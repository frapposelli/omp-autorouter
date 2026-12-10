// Lint rules are the enforceable half of this repository's conventions. A rule's message is written
// for whoever trips it: what is wrong, why it matters here, and what to use instead.
// `boundaries` holds the rules that need no type information, so test/lint-rules.ts can run them on
// small examples and prove each one fires on the bad form and stays quiet on the good one.

import js from "@eslint/js";
import tseslint from "typescript-eslint";

const SOURCES = ["**/*.ts", "**/*.tsx"];

/** @type {import("typescript-eslint").ConfigArray} */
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
    },
  },
  {
    // The one module that runs only inside omp: it is reached through import() and may use the JSX runtime.
    files: ["configview.tsx"],
    rules: { "@typescript-eslint/no-restricted-imports": "off" },
  },
];

export default tseslint.config(
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.js"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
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
