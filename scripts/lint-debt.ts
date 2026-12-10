// Prints how many existing lint violations are still allowed by eslint-suppressions.json.
// Every entry is debt: the number only goes down (ESLint fails on a new violation, and on an entry that no longer occurs).

import suppressions from "../eslint-suppressions.json" with { type: "json" };

const byRule = new Map<string, number>();
for (const rules of Object.values(suppressions)) {
  for (const [rule, { count }] of Object.entries(rules)) byRule.set(rule, (byRule.get(rule) ?? 0) + count);
}
const total = [...byRule.values()].reduce((a, b) => a + b, 0);
for (const [rule, count] of [...byRule].sort((a, b) => b[1] - a[1]))
  console.log(`${String(count).padStart(4)}  ${rule}`);
console.log(`${String(total).padStart(4)}  total suppressed violations`);
