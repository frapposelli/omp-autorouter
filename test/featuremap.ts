// Reads docs/features.md and says what in it is no longer true of the repository.

import * as fs from "node:fs";
import * as path from "node:path";

interface Feature {
  title: string;
  /** Source files, each with the names the entry says to look for in it. */
  code: Array<{ file: string; names: string[] }>;
  /** Test files, each with the parts of test names the entry quotes. */
  tests: Array<{ file: string; titles: string[] }>;
  /** `/router …` commands that show the feature. */
  tryCommands: string[];
}

const backticked = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1] ?? []);

/** The entries of the map: every `## ` section with its Code, Tests and Try lines. */
export function parseFeatureMap(markdown: string): Feature[] {
  const features: Feature[] = [];
  for (const section of markdown.split(/^## /m).slice(1)) {
    const lines = section.split("\n");
    const feature: Feature = { title: lines[0]?.trim() ?? "", code: [], tests: [], tryCommands: [] };
    for (const line of lines) {
      if (line.startsWith("- Code:"))
        for (const [, file, names] of line.matchAll(/`([^`]+)`(?: \(([^)]*)\))?/g))
          if (file) feature.code.push({ file, names: backticked(names ?? "") });
      if (line.startsWith("- Tests:"))
        for (const part of line.slice("- Tests:".length).split(";")) {
          const file = backticked(part)[0];
          if (file) feature.tests.push({ file, titles: [...part.matchAll(/"([^"]+)"/g)].flatMap((m) => m[1] ?? []) });
        }
      if (line.startsWith("- Try:")) feature.tryCommands.push(...backticked(line));
    }
    features.push(feature);
  }
  return features;
}

/** The names of the tests in a file: the first argument of each `test(`. */
function testTitles(source: string): string[] {
  return [...source.matchAll(/^\s*test\(\s*(["'`])(.+?)\1,/gm)].flatMap((m) => m[2] ?? []);
}

function filesUnder(repo: string, dir: string, suffix: RegExp): string[] {
  return fs
    .readdirSync(path.join(repo, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => suffix.test(f))
    .map((f) => path.posix.join(dir, f))
    .sort();
}

/**
 * What the map says that the repository at `repo` does not bear out, one line each; empty when it is true.
 * `subcommands` are the words after `/router` that the help lists.
 */
export function featureMapProblems(markdown: string, repo: string, subcommands: string[]): string[] {
  const problems: string[] = [];
  const features = parseFeatureMap(markdown);
  const read = (file: string): string | undefined => {
    const full = path.join(repo, file);
    return fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full, "utf8") : undefined;
  };
  for (const f of features) {
    const where = `docs/features.md, "${f.title}"`;
    if (!f.code.length || !f.tests.length || !f.tryCommands.length)
      problems.push(
        `${where}: an entry needs a "- Code:", a "- Tests:" and a "- Try:" line, each naming at least one thing. Copy the shape of the entry above it.`,
      );
    for (const { file, names } of f.code) {
      const source = read(file);
      if (source === undefined) {
        problems.push(
          `${where}: ${file} does not exist. Name the file that holds this now, or drop it from the entry.`,
        );
        continue;
      }
      for (const name of names)
        if (!new RegExp(`\\b${name}\\b`).test(source))
          problems.push(`${where}: \`${name}\` is not in ${file}. It was renamed or moved: name what replaced it.`);
    }
    for (const { file, titles } of f.tests) {
      const source = read(file);
      if (source === undefined) {
        problems.push(`${where}: ${file} does not exist. Name the test file that covers this now.`);
        continue;
      }
      const names = testTitles(source);
      for (const title of titles)
        if (!names.some((n) => n.includes(title)))
          problems.push(
            `${where}: no test in ${file} has "${title}" in its name. Quote part of the name of a test that covers this feature (the names are the first argument of each test( in that file).`,
          );
    }
    for (const command of f.tryCommands)
      if (!/^\/router( |$)/.test(command))
        problems.push(
          `${where}: \`${command}\` is not a /router command. A Try line holds commands that "bun run sandbox" can run, and it runs nothing else.`,
        );
  }

  const inCode = new Set(features.flatMap((f) => f.code.map((c) => c.file)));
  for (const file of filesUnder(repo, "src", /\.tsx?$/))
    if (!inCode.has(file))
      problems.push(
        `${file} is in no entry of docs/features.md. Add it to the "- Code:" line of the feature it belongs to, with the names to look for in it; a new feature gets a new entry.`,
      );
  const inTests = new Set(features.flatMap((f) => f.tests.map((t) => t.file)));
  for (const file of [...filesUnder(repo, "test", /\.test\.ts$/), ...filesUnder(repo, "e2e", /\.e2e\.ts$/)])
    if (!inTests.has(file))
      problems.push(
        `${file} is in no entry of docs/features.md. Add it to the "- Tests:" line of the feature it covers, with part of the name of one of its tests.`,
      );
  const tried = new Set(features.flatMap((f) => f.tryCommands.map((c) => c.split(" ")[1] ?? "")));
  for (const sub of subcommands)
    if (!tried.has(sub))
      problems.push(
        `"/router ${sub}" is in /router help and in no "- Try:" line of docs/features.md. Add a command that shows it to the entry of its feature: "bun run e2e" will run it.`,
      );
  return problems;
}
