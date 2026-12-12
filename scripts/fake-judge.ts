// A stand-in for `omp auth-gateway stdio`: answers the router's judge requests from a script instead of
// a model, so the whole path (omp → extension → gateway child → answer → report) runs without
// credentials or network. `bun run sandbox` and the end-to-end test put it behind a real omp through
// OMP_AUTOROUTER_GATEWAY.
//
// How it answers a classification, given the prompt (`state.current_task`) and the tiers asked about:
// - `tier:<name>` anywhere in the prompt: that tier (if it is one of them);
// - otherwise by length: under 40 characters the lowest tier, over 200 the highest, else the middle one.
// `confidence:<0..1>` in the prompt sets the confidence (default 0.9).
// A scoring request is always answered "adequate". FAKE_JUDGE=down answers every request with 503.

import { isRecord } from "../src/domain/textutil.ts";

/** The value at `path` inside `value`, or undefined as soon as a step is not an object. */
function at(value: unknown, ...path: string[]): unknown {
  let here = value;
  for (const key of path) here = isRecord(here) ? here[key] : undefined;
  return here;
}

function classify(task: string, first: string, tiers: string[]): { choice: string; confidence: number } {
  const named = /tier:([\w-]+)/.exec(task)?.[1];
  const byLength =
    (task.length < 40 ? first : task.length > 200 ? tiers[tiers.length - 1] : tiers[(tiers.length - 1) >> 1]) ?? first;
  const confidence = Number(/confidence:([\d.]+)/.exec(task)?.[1] ?? 0.9);
  return { choice: named && tiers.includes(named) ? named : byLength, confidence };
}

function answer(path: unknown, body: unknown): { status: number; body: unknown } {
  if (process.env.FAKE_JUDGE === "down") return { status: 503, body: { error: { message: "the fake judge is down" } } };
  if (path === "/v1/models") return { status: 200, body: { data: [{ id: "fake/judge", kind: "judge", api: "fake" }] } };
  if (at(body, "questions", "verdict") !== undefined)
    return {
      status: 200,
      body: { model: "fake-judge", answers: { verdict: { type: "choice", choice: "adequate", confidence: 0.9 } } },
    };
  const criteria = at(body, "questions", "tier", "criteria");
  const tiers = isRecord(criteria) ? Object.keys(criteria) : [];
  const [first] = tiers;
  if (first === undefined) return { status: 400, body: { error: { message: "no tiers in the question" } } };
  const task = at(body, "state", "current_task");
  const { choice, confidence } = classify(typeof task === "string" ? task : "", first, tiers);
  const rest = (1 - confidence) / Math.max(1, tiers.length - 1);
  return {
    status: 200,
    body: {
      model: "fake-judge",
      answers: {
        tier: {
          type: "choice",
          choice,
          confidence,
          probabilities: Object.fromEntries(tiers.map((t) => [t, t === choice ? confidence : rest])),
        },
      },
    },
  };
}

process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (!line.trim()) continue;
    const request: unknown = JSON.parse(line);
    process.stdout.write(
      `${JSON.stringify({ id: at(request, "id"), ...answer(at(request, "path"), at(request, "body")) })}\n`,
    );
  }
});
