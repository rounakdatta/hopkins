// Tells hopkins which of its runs the app has in view, so a done run's tab is never closed under
// someone reading it. Paseo keeps each app's focused tab to itself (the daemon uses it for
// notifications), but a plugin can ask for the focused agent's composer, and a run's composer carries
// the run's metadata: its task id. It is asked for the host this hopkins is on, so each computer's own
// hopkins tells for the runs there (a helper passes it on, server/helper.ts).

import type { PluginClientContext } from "@getpaseo/plugin/client";
import { runFocusRpc } from "../shared/rpc";
import { focusedTask } from "../shared/runs";

/** How often it is looked: a tab closes a minute after its report at the earliest. */
const LOOK_MS = 5_000;
/** While a run stays in view, it is told again this often (the server holds the tab for two minutes after the last). */
const EVERY_MS = 30_000;

/** Returns how to stop. An app that does not say what is focused reports nothing. */
export function reportFocus(client: Pick<PluginClientContext, "composers" | "rpc">, now: () => number = Date.now): () => void {
  let told: { task: string; at: number } | null = null;
  const look = () => {
    let task: string | null = null;
    try {
      task = focusedTask(client.composers({ focused: true }));
    } catch {
      // An older app: as if nothing were in view.
    }
    if (!task) told = null;
    else if (told?.task !== task || now() - told.at >= EVERY_MS) {
      told = { task, at: now() };
      client.rpc(runFocusRpc, { task }).catch(() => undefined);
    }
  };
  look();
  const timer = setInterval(look, LOOK_MS);
  return () => clearInterval(timer);
}
