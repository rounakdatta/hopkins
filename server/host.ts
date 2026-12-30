// What hopkins uses of the plugin host. Each of its two roles (roles.ts) is started with this much.

import type { PluginServerContext } from "@getpaseo/plugin/server";

export type Host = Pick<PluginServerContext, "registerSettings" | "addHook" | "handle">;

/** Resolves when a subscriber lets go: a subscription lives as long as its handler is pending. */
export function released(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
