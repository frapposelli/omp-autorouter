// omp-autorouter: classify each user prompt with an omp judge model (System One)
// and switch the session model + thinking level to the configured tier. Learns per-tier bias and
// confidence gates from feedback, and backtests routing against logged decisions or a corpus.
//
// This file is the wiring: it registers the router (router.ts) for omp's events and the `/router`
// command (commands.ts), and weaves the status chip into the status line.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { modelKey } from "../domain/models.ts";
import { errorMessage } from "../domain/textutil.ts";
import { configPath, loadConfig } from "../infra/configfile.ts";
import type { ChipTheme, Row } from "../view/report.ts";
import { plainRows, renderRows, storedRows } from "../view/report.ts";
import type { PresetLayout } from "../view/statusbar.ts";
import { wovenLayout } from "../view/statusbar.ts";
import { RouterCommands } from "./commands.ts";
import type { HostModel, RouterRegistrar } from "./port.ts";
import type { RouterDeps } from "./router.ts";
import { Autorouter } from "./router.ts";
import { Subagents } from "./subagents.ts";
import { Verification } from "./verification.ts";

const REPORT_TYPE = "omp-autorouter.report";

interface SettingHandle {
  get(scope: unknown): unknown;
  override(scope: unknown, value: unknown): void;
}

/**
 * Put extension statuses (`ctx.ui.setStatus`) inside omp's status line instead of a separate footer
 * row: the active preset is re-expressed as `custom` with the `status` segment right after `model`,
 * keeping the preset's own segments and segment options, and the footer copy is turned off.
 * Runtime-only overrides (never persisted), applied while the extension loads because the status
 * line reads its layout before any session event.
 *
 * omp's settings registry and preset table only resolve inside the omp runtime, so they are
 * imported here rather than statically: the pure modules and tests load without omp.
 */
async function weaveStatusSegment(pi: ExtensionAPI): Promise<void> {
  let lookup: (id: string) => SettingHandle | undefined;
  let presets: Record<string, PresetLayout> = {};
  try {
    ({ lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry"));
  } catch {
    return;
  }
  try {
    ({ STATUS_LINE_PRESETS: presets } = await import("@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets"));
  } catch {
    // Without the preset table, `custom` and the settings' own segment lists still weave correctly.
  }
  const scope = pi.pi?.settings;
  const [preset, left, right, options, hookFooter] = [
    "preset",
    "leftSegments",
    "rightSegments",
    "segmentOptions",
    "showHookStatus",
  ].map((k) => lookup(`statusLine.${k}`));
  if (!scope || !preset || !left || !right || !options || !hookFooter) return;
  const weave = wovenLayout(String(preset.get(scope)), presets, {
    leftSegments: (left.get(scope) as string[] | undefined) ?? [],
    rightSegments: (right.get(scope) as string[] | undefined) ?? [],
    segmentOptions: (options.get(scope) as Record<string, Record<string, unknown>> | undefined) ?? {},
  });
  // Unknown layout: keep the bar as is, and keep the footer row so the chip stays visible.
  if (weave.kind === "unknown") return;
  if (weave.kind === "woven") {
    left.override(scope, weave.layout.leftSegments);
    right.override(scope, weave.layout.rightSegments);
    options.override(scope, weave.layout.segmentOptions);
    preset.override(scope, "custom");
  }
  // Every extension's status now renders inline in the `status` segment, so the footer copy goes.
  if (hookFooter.get(scope) !== false) hookFooter.override(scope, false);
}

export default async function autorouter(pi: ExtensionAPI): Promise<void> {
  try {
    if (loadConfig(configPath()).config.enabled) await weaveStatusSegment(pi);
  } catch (err) {
    // The status-line weave is cosmetic; the router and /router must register regardless.
    pi.logger?.warn?.(`autorouter: status line not woven: ${errorMessage(err)}`);
  }
  registerAutorouter(pi);
}

/**
 * A handler omp can call without risk: a failure, thrown or rejected, is logged under the event's name
 * and the handler answers `undefined` (no opinion) instead of throwing into omp's event loop.
 */
function guarded<A extends unknown[], R>(
  pi: Pick<RouterRegistrar, "logger">,
  event: string,
  handler: (...args: A) => R | Promise<R>,
): (...args: A) => R | undefined | Promise<R | undefined> {
  const report = (err: unknown): undefined => {
    pi.logger.error(`autorouter ${event}: ${errorMessage(err)}`);
    return undefined;
  };
  return (...args) => {
    try {
      const result = handler(...args);
      return result instanceof Promise ? result.catch(report) : result;
    } catch (err) {
      return report(err);
    }
  };
}

/** Wires the router into the host. `deps` replaces what it would otherwise take from the system (see RouterDeps). */
export function registerAutorouter(pi: RouterRegistrar, deps: RouterDeps = {}): void {
  let router: Autorouter | undefined;
  const get = (): Autorouter => {
    router ??= new Autorouter(pi, deps);
    return router;
  };

  /** Subagent routing and verification, built with the router on first use. */
  let steps: { subagents: Subagents<HostModel>; verification: Verification<HostModel> } | undefined;
  const getSteps = () => (steps ??= { subagents: new Subagents(get()), verification: new Verification(get()) });

  pi.setLabel?.("Autorouter");

  pi.registerMessageRenderer?.(
    REPORT_TYPE,
    (message: { details?: { rows?: Row[] } }, _opts: unknown, theme: ChipTheme) => {
      const rows = storedRows(message.details?.rows);
      if (!rows) return undefined;
      // One leading space; the rows themselves never exceed the remaining width.
      return { render: (width: number) => renderRows(rows, theme, Math.max(1, width - 1)).map((r) => ` ${r}`) };
    },
  );

  pi.on(
    "session_start",
    guarded(pi, "session_start", (_event, ctx) => {
      const r = get();
      if (ctx.agent?.kind !== "main") return;
      r.syncSession(ctx);
      r.updateStatus(ctx);
      r.warmEvaluator();
      if (r.warnings.length && ctx.hasUI)
        ctx.ui.notify(`autorouter config warnings:\n- ${r.warnings.join("\n- ")}`, "warning");
    }),
  );

  pi.on(
    "input",
    guarded(pi, "input", async (event, ctx) => {
      const r = get();
      if (ctx.agent?.kind !== "main") return undefined;
      r.syncSession(ctx);
      if (!r.cfg.routing.routeWhileStreaming && !ctx.isIdle()) {
        r.markSkipped(event.text ?? "");
        return undefined;
      }
      getSteps().verification.begin(
        await r.route(event.text ?? "", ctx, `input:${event.source ?? "?"}`, (event.images?.length ?? 0) > 0),
      );
      return undefined;
    }),
  );

  // Print, JSON and ACP prompts bypass `input`; this catches them. In the TUI and RPC `input` already routed what
  // the user typed, and this event also fires for harness prompts (auto-continue, resume, skill kickoffs) that
  // must not be classified, so those modes are skipped here.
  pi.on(
    "before_agent_start",
    guarded(pi, "before_agent_start", async (event, ctx) => {
      if (event.reason === "revive") return undefined;
      if (ctx.mode === "tui" || ctx.mode === "rpc") return undefined;
      getSteps().verification.begin(
        await get().route(event.prompt ?? "", ctx, "before_agent_start", (event.images?.length ?? 0) > 0),
      );
      return undefined;
    }),
  );

  pi.on(
    "before_subagent_spawn",
    guarded(pi, "before_subagent_spawn", (event, ctx) => getSteps().subagents.model(event, ctx)),
  );
  // `task` assignments, so each subagent can be classified on its own step (routeSubagents.classify).
  pi.on(
    "tool_call",
    guarded(pi, "tool_call", (event) => getSteps().subagents.noteTaskCall(event)),
  );
  pi.on(
    "tool_result",
    guarded(pi, "tool_result", (event, ctx) => {
      if (ctx.agent?.kind === "main") getSteps().verification.noteToolResult(event);
    }),
  );
  pi.on(
    "session_stop",
    guarded(pi, "session_stop", (event, ctx) =>
      ctx.agent?.kind === "main" ? getSteps().verification.onSessionStop(ctx, event.signal) : undefined,
    ),
  );

  pi.on(
    "auto_retry_start",
    guarded(pi, "auto_retry_start", (_event, ctx) => {
      if (ctx.agent?.kind === "main") get().onRetry(modelKey(ctx.models.current()), ctx);
    }),
  );
  pi.on(
    "retry_fallback_applied",
    guarded(pi, "retry_fallback_applied", (event, ctx) => {
      if (ctx.agent?.kind === "main") get().onFallback(ctx, event);
    }),
  );
  pi.on(
    "agent_end",
    guarded(pi, "agent_end", (event, ctx) => {
      if (ctx.agent?.kind === "main") get().onAgentEnd(event.messages, modelKey(ctx.models.current()), ctx);
    }),
  );
  pi.on(
    "session_shutdown",
    guarded(pi, "session_shutdown", async () => {
      await router?.shutdown();
    }),
  );

  pi.registerCommand("router", {
    description: "Auto model router: status, config, test, feedback, learning, backtest",
    handler: async (args, ctx) => {
      let result: Row[] | string;
      try {
        result = await new RouterCommands(get()).command(args ?? "", ctx);
      } catch (err) {
        result = `autorouter error: ${errorMessage(err)}`;
      }
      try {
        if (typeof result === "string") {
          if (result) ctx.ui.notify(result, "info");
          return;
        }
        // Plain text is the fallback for hosts without the renderer; the TUI draws the rows with colors.
        pi.sendMessage({
          customType: REPORT_TYPE,
          content: `\`\`\`\n${plainRows(result)}\n\`\`\``,
          details: { rows: result },
          display: true,
          excludeFromContext: true,
        });
      } catch (err) {
        pi.logger.error(`autorouter /router: ${errorMessage(err)}`);
      }
    },
  });
}
