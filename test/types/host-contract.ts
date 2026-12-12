// Compile-time only (never imported or run): proves `bun run typecheck` rejects the host-contract
// mistakes it exists to catch. Each `@ts-expect-error` fails the type check if its line stops being an error.

import type { BeforeSubagentSpawnEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { CatalogModel } from "../../src/domain/models.ts";
import { resolveTier } from "../../src/domain/models.ts";
import { DEFAULT_CONFIG } from "../../src/domain/config.ts";
import { Autorouter } from "../../src/host/router.ts";
import type { HostModel, RouterContext, RouterHost, RouterRegistrar } from "../../src/host/port.ts";
import { defined, mockHost } from "../helpers.ts";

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
const picked = resolveTier(defined(DEFAULT_CONFIG.tiers[0], "the first default tier"), DEFAULT_CONFIG, ctx.models, {
  index: 0,
}).model;
if (picked) void pi.setModel(picked);

// @ts-expect-error the router's catalog view of a model is not a host model: setModel needs the host's object.
void pi.setModel(routerModel);

// @ts-expect-error "default" is the router's "leave thinking alone", never a level to send to the host.
pi.setThinkingLevel("default");

// ── the router's view of its host (src/host/port.ts) ─────────────────────────

// Good: omp's own objects are what the ports describe. If an omp upgrade changes a member the router
// uses, these three lines stop compiling.
const asHost: RouterHost<HostModel> = pi;
const asRegistrar: RouterRegistrar = pi;
const asContext: RouterContext<HostModel> = ctx;
void [asHost, asRegistrar, asContext];

// Good: the tests' fake host fits the same ports, so a router built on it is the router omp runs.
const fake = mockHost(() => "simple");
const fakeAsRegistrar: RouterRegistrar = fake.pi;
const fakeAsContext: RouterContext<CatalogModel> = fake.ctx;
void [fakeAsRegistrar, fakeAsContext, new Autorouter(fake.pi)];

// @ts-expect-error the fake's context speaks of catalog models: it cannot stand in where omp's models are required.
const wrongModels: RouterContext<HostModel> = fake.ctx;
void wrongModels;

// A fake event is checked against the payload omp declares for it.
void fake.emit("before_subagent_spawn", { agent: "explore", invocationKind: "task" });
// @ts-expect-error the bug the first audit found: the agent is its name, not an object holding one.
void fake.emit("before_subagent_spawn", { agent: { name: "explore" } });
// @ts-expect-error an event the router does not subscribe to.
void fake.emit("turn_start", {});
// @ts-expect-error a field omp's input event does not have.
void fake.emit("input", { prompt: "text" });
