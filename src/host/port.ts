// What the router needs of its host, and nothing more. omp's ExtensionAPI and ExtensionContext fit
// these (test/types/host-contract.ts proves it against the pinned omp), and a test's fake host fits
// them too, so neither needs a cast.

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { CatalogModel, ModelFacade } from "../domain/models.ts";
import type { BranchEntryLike } from "../domain/state.ts";
import type { ChipTheme } from "../view/report.ts";

/**
 * The level `pi.setThinkingLevel` is declared to take. omp's session also accepts "auto" (its
 * ConfiguredThinkingLevel), which the extension API's parameter type leaves out as of omp 19.4.10.
 */
export type HostThinking = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

/** The session a handler or command runs in. `M` is the host's own model object. */
export interface RouterContext<M extends CatalogModel> {
  /** False in print and RPC modes: nothing to notify, no status line. */
  readonly hasUI: boolean;
  /** "tui" when custom terminal components can be shown. */
  readonly mode: string;
  /** The session's working directory. */
  readonly cwd: string;
  /** Whether the agent is idle (not streaming). */
  isIdle(): boolean;
  getContextUsage(): { tokens: number } | undefined;
  /** "main" for a top-level session, "sub" for a spawned one. */
  readonly agent: { readonly kind: string };
  readonly models: ModelFacade<M> & { current(): M | undefined };
  readonly sessionManager: {
    /** The entries of the active branch, oldest first. */
    getBranch(): readonly BranchEntryLike[];
    getSessionId(): string;
  };
  readonly ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
    readonly theme: ChipTheme;
    /** Show a terminal component until it calls `done` (the `/router models` editor). */
    custom: ExtensionContext["ui"]["custom"];
  };
}

/** What the router asks of the host outside of a handler's context. */
export interface RouterHost<M extends CatalogModel> {
  /** Switch the session's model; false when the host refuses. */
  setModel(model: M): Promise<boolean>;
  getThinkingLevel(): string | undefined;
  setThinkingLevel(level: HostThinking): void;
  /** Add a custom entry to the session (the decision, for the transcript). */
  appendEntry(type: string, data: unknown): void;
  readonly logger: { warn(message: string): void; error(message: string): void };
  /** Run a command on this machine (the verification checks). */
  exec: ExtensionAPI["exec"];
}

/** omp's own model object: what `ctx.models` returns and `pi.setModel` takes. */
export type HostModel = Parameters<ExtensionAPI["setModel"]>[0];

/**
 * What registering the router needs on top of RouterHost: omp's event bus and command registry, with
 * omp's own signatures, so every handler is checked against the event omp really sends. The two
 * optional members are newer than the oldest omp the router runs in.
 */
export type RouterRegistrar = RouterHost<HostModel> &
  Pick<ExtensionAPI, "on" | "registerCommand" | "sendMessage"> &
  Partial<Pick<ExtensionAPI, "setLabel" | "registerMessageRenderer">>;

/** The id of the session `ctx` runs in; "" when the host cannot say (a session that is closing). */
export function safeSessionId(ctx: Pick<RouterContext<CatalogModel>, "sessionManager">): string {
  try {
    return ctx.sessionManager.getSessionId() ?? "";
  } catch {
    return "";
  }
}
