// Compile-time only (never imported or run): proves `bun run typecheck` rejects the host-contract
// mistakes it exists to catch. Each `@ts-expect-error` fails the type check if its line stops being an error.

import type { BeforeSubagentSpawnEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { CatalogModel } from "../../src/domain/models.ts";
import { resolveTier } from "../../src/domain/models.ts";
import { DEFAULT_CONFIG } from "../../src/domain/config.ts";

declare const pi: ExtensionAPI;
declare const ctx: ExtensionContext;
declare const spawn: BeforeSubagentSpawnEvent;
declare const routerModel: CatalogModel;

// @ts-expect-error omp sends the agent's definition name as a string, not an object with a name.
void spawn.agent.name;
// Good: the name is the string itself.
const name: string = spawn.agent;
void name;

// Good: what the host's model facade resolves is the host's own model, accepted by setModel.
const picked = resolveTier(DEFAULT_CONFIG.tiers[0], DEFAULT_CONFIG, ctx.models, { index: 0 }).model;
if (picked) void pi.setModel(picked);

// @ts-expect-error the router's catalog view of a model is not a host model: setModel needs the host's object.
void pi.setModel(routerModel);

// @ts-expect-error "default" is the router's "leave thinking alone", never a level to send to the host.
pi.setThinkingLevel("default");
