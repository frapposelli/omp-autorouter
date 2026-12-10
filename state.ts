// Build the bounded, redacted /v1/systemone `state` from the prompt + session branch.
// Pure module.

import { clamp } from "./numbers.ts";
import { fitText, normalizeForHash, redact, textCost } from "./textutil.ts";
import type { RecentMessage, SystemOneState } from "./types.ts";

/** Minimal shape of omp session branch entries we read (everything else ignored). */
export interface BranchEntryLike {
  type?: string;
  message?: { role?: string; content?: unknown };
}

const ORIGINAL_MAX = 2000;
const RECENT_EACH_MAX = 3000;
const RECENT_HARD_MAX = 8;

/** Text of a message `content` (string or block array); tool calls counted separately. */
export function contentText(content: unknown): { text: string; toolCalls: number } {
  if (typeof content === "string") return { text: content, toolCalls: 0 };
  if (!Array.isArray(content)) return { text: "", toolCalls: 0 };
  const parts: string[] = [];
  let toolCalls = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "toolCall") toolCalls++;
  }
  return { text: parts.join("\n").trim(), toolCalls };
}

interface Transcript {
  messages: RecentMessage[];
  messageCount: number;
  toolCount: number;
}

function readTranscript(branch: readonly BranchEntryLike[] | undefined): Transcript {
  const messages: RecentMessage[] = [];
  let messageCount = 0;
  let toolCount = 0;
  for (const entry of branch ?? []) {
    if (entry?.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role === "toolResult") {
      toolCount++;
      continue;
    }
    if (role !== "user" && role !== "assistant") continue;
    messageCount++;
    const { text, toolCalls } = contentText(entry.message.content);
    if (role === "assistant") toolCount += toolCalls;
    if (text) messages.push({ role, content: text });
  }
  return { messages, messageCount, toolCount };
}

function stateCost(s: SystemOneState): number {
  return JSON.stringify(s).length;
}

/**
 * Budgeting mirrors claude-autorouter's buildState: current task gets up to 55% of the
 * budget, original task ≤2000, each recent message ≤3000, newest messages kept first,
 * then everything is shrunk until the serialized state fits `stateChars`.
 */
export function buildState(opts: {
  prompt: string;
  branch?: readonly BranchEntryLike[];
  historyMessages: number;
  stateChars: number;
}): SystemOneState {
  const budget = Math.max(300, opts.stateChars);
  const prompt = redact(opts.prompt);
  const tr = readTranscript(opts.branch);

  // At before_agent_start the prompt may already be the last user message: don't double-count.
  const msgs = tr.messages.slice();
  const last = msgs[msgs.length - 1];
  if (last && last.role === "user" && normalizeForHash(last.content) === normalizeForHash(opts.prompt)) msgs.pop();

  const firstUser = msgs.find((m) => m.role === "user");
  const keep = clamp(opts.historyMessages, 0, RECENT_HARD_MAX);

  const currentBudget = Math.floor(budget * 0.55);
  const state: SystemOneState = {
    system: "",
    original_task: firstUser
      ? fitText(redact(firstUser.content), Math.min(ORIGINAL_MAX, Math.floor(budget * 0.15)))
      : "",
    current_task: fitText(prompt, currentBudget),
    recent_messages: [],
    message_count: tr.messageCount + 1,
    tool_count: tr.toolCount,
    context_is_excerpt: true,
  };

  // Fill recent messages newest-first within the remaining budget.
  const recent = keep > 0 ? msgs.slice(-keep) : [];
  const overhead = 32; // {"role":"assistant","content":""},
  let remaining = budget - stateCost(state);
  const picked: RecentMessage[] = [];
  for (let i = recent.length - 1; i >= 0 && remaining > overhead + 40; i--) {
    const m = recent[i];
    const room = Math.min(RECENT_EACH_MAX, remaining - overhead);
    const content = fitText(redact(m.content), room);
    if (!content) break;
    picked.unshift({ role: m.role, content });
    remaining -= textCost(content) + overhead;
  }
  state.recent_messages = picked;

  // Final guard: drop oldest recent messages, then shrink texts, until it fits.
  while (stateCost(state) > budget && state.recent_messages.length) state.recent_messages.shift();
  if (stateCost(state) > budget) {
    state.original_task = fitText(state.original_task, Math.floor(state.original_task.length / 2));
  }
  let guard = 0;
  while (stateCost(state) > budget && guard++ < 20) {
    const over = stateCost(state) - budget;
    state.current_task = fitText(state.current_task, Math.max(0, textCost(state.current_task) - over - 8));
  }
  return state;
}
