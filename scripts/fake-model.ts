// A stand-in for a model provider: an OpenAI-compatible chat server that answers every request with a
// fixed sentence naming the model it was asked for, and remembers which models it was asked for. With it
// omp can run a whole turn (prompt, model, answer) with no network and no credentials: the sandbox
// declares it as a provider in the throwaway home's models.yml (scripts/sandbox.ts, `models`).

import { isRecord } from "../src/domain/textutil.ts";

export interface FakeModel {
  /** `http://127.0.0.1:<port>/v1` */
  baseUrl: string;
  /** The `model` of each chat request received, in order. */
  asked: string[];
  close(): void;
}

const chunk = (model: string, delta: Record<string, unknown>, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

export function startFakeModel(): FakeModel {
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body: unknown = await req.json();
        const model = isRecord(body) && typeof body.model === "string" ? body.model : "unknown";
        asked.push(model);
        const text = `Done, answered by ${model}.`;
        const usage = { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 };
        const events =
          chunk(model, { role: "assistant", content: "" }, null) +
          chunk(model, { content: text }, null) +
          chunk(model, {}, "stop") +
          `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model, choices: [], usage })}\n\n` +
          "data: [DONE]\n\n";
        return new Response(events, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ error: { message: `fake model: no ${url.pathname}` } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, asked, close: () => void server.stop(true) };
}
