// hopkins has one of two roles on a computer (docs/design/computers.md). The main one keeps the reminders
// and tasks and starts what is due (app.ts). A helper keeps nothing: the chats on its computer use the
// hopkins on another one (helper.ts). "Use the hopkins on another computer" in the settings says which,
// and takes hold at once.
//
// Paseo takes a plugin's settings, RPCs and hooks only while it starts. So they are registered here, once,
// and go to whichever role is running.

import fs from "node:fs";
import path from "node:path";
import type { PluginServerContext, PluginSettingsState, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import * as contracts from "../shared/rpc";
import { hopkinsSettings, type settingsSchema } from "../shared/settings";
import { startHopkins, type StartOptions } from "./app";
import { startHelper } from "./helper";
import type { Host } from "./host";
import { consoleLogger, errorText } from "./log";
import { defaultDataDir, STATE_FILE } from "./store";
import { withTimeout } from "./thread-port";

export type Role = "main" | "helper";

const HOOKS = ["agent.open.before", "agent.turn.before", "agent.permission.after", "agent.turn.after"] as const;

/** In a helper's data folder, so that its next start knows before the settings are read. */
export const HELPER_FILE = "helper";
/** How long a hopkins that never ran on this computer waits for its settings before it is a main one. */
const DECIDE_MS = 20_000;
/** How long an opening chat waits for that. */
const HOOK_MS = 3_000;

type Handler = (input: unknown, context: unknown) => unknown;

interface Running {
  role: Role;
  handlers: Map<string, Handler>;
  hooks: Map<string, Handler>;
  /** Aborted when the role ends: what it has open closes, and whoever had it open asks again. */
  over: AbortController;
  stop: () => void;
}

export function startRoles(server: PluginServerContext, options: StartOptions = {}): () => void {
  const log = options.log ?? consoleLogger;
  const dataDir = options.dataDir ?? defaultDataDir();
  const marker = path.join(dataDir, HELPER_FILE);
  const settings = server.registerSettings(hopkinsSettings);
  let running: Running | null = null;
  let stopped = false;
  let known: () => void = () => undefined;
  const decided = new Promise<void>((resolve) => {
    known = resolve;
  });

  const end = (): void => {
    const was = running;
    running = null;
    was?.over.abort();
    was?.stop();
  };

  const become = (role: Role): void => {
    if (stopped || running?.role === role) return;
    if (running) log.info(role === "helper" ? "from now on the chats here use the hopkins on another computer" : "from now on the chats here use this hopkins");
    end();
    const next: Running = { role, handlers: new Map(), hooks: new Map(), over: new AbortController(), stop: () => undefined };
    const host = {
      registerSettings: () => settings,
      handle: (contract: { name: string }, handler: Handler) => void next.handlers.set(contract.name, handler),
      addHook: (name: string, handler: Handler) => {
        next.hooks.set(name, handler);
        return () => void next.hooks.delete(name);
      },
    } as unknown as Host;
    next.stop = role === "helper" ? startHelper(host, options) : startHopkins(host, options);
    running = next;
    remember(role);
    known();
  };

  const remember = (role: Role): void => {
    try {
      if (role === "main") return fs.rmSync(marker, { force: true });
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(marker, "The chats on this computer use the hopkins on another one (Settings → Plugins → hopkins).\n", { mode: 0o600 });
    } catch (err) {
      log.warn("could not note this hopkins's role: the next start waits for the settings", { error: errorText(err) });
    }
  };

  const follow = (state: PluginSettingsState<typeof settingsSchema>): void => {
    try {
      if (state.status === "ready") become(state.values.useAnother ? "helper" : "main");
      else if (!running) become("main"); // it says so itself, and keeps to the defaults
    } catch (err) {
      log.error("could not take the role the settings name", { error: errorText(err) });
    }
  };

  // It is what it was the last time until the settings say otherwise, so a chat that opens right after a
  // restart has its tools. Only a hopkins that never ran here waits for them: a helper must not begin by
  // setting up a conversation of its own.
  if (fs.existsSync(marker)) become("helper");
  else if (fs.existsSync(path.join(dataDir, STATE_FILE))) become("main");
  const unsubscribe = settings.subscribe(follow);
  void withTimeout(settings.read(), DECIDE_MS, "reading the settings")
    .then(follow)
    .catch((err) => {
      log.warn("could not read the settings", { error: errorText(err) });
      follow({ status: "invalid", revision: "", error: errorText(err) });
    });

  for (const contract of Object.values(contracts)) {
    const serve = async (input: unknown, context: PluginSubscriptionContext) => {
      if (!running) await decided;
      const now = running;
      const handler = now?.handlers.get(contract.name);
      if (!now || !handler) throw new Error(now?.role === "helper" ? "the chats on this computer use the hopkins on another one" : "this hopkins keeps its own reminders and tasks");
      if (!("event" in contract)) return handler(input, context);
      const { paseo, signal } = context;
      return handler(input, { paseo, push: (event: unknown) => context.push(event), signal: AbortSignal.any([signal, now.over.signal]) });
    };
    server.handle(contract as never, serve as never);
  }

  for (const name of HOOKS) {
    server.addHook(name, (async (event: unknown, context: unknown) => {
      if (!running) await Promise.race([decided, new Promise((resolve) => setTimeout(resolve, HOOK_MS).unref?.())]);
      return running?.hooks.get(name)?.(event, context);
    }) as never);
  }

  return () => {
    stopped = true;
    unsubscribe();
    end();
  };
}
