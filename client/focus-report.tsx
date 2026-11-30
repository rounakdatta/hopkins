// Tells hopkins which of its runs the app has in view, so a done run's tab is never closed under
// someone reading it. Paseo keeps each app's focused tab to itself (the daemon uses it for
// notifications; plugins cannot read it), but a plugin component can ask for the focused agent's
// composer, and a run's composer carries the run's metadata: its task id. Mounted with the sidebar
// row; renders nothing. An app without the composer API (or one that refuses it here) reports
// nothing, and the row is unaffected.

import { useEffect, useRef } from "react";
import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { runFocusRpc } from "../shared/rpc";
import { focusedTask } from "../shared/runs";

/** While a run stays in view, it is told again this often (the server holds the tab for two minutes after the last). */
const EVERY_MS = 30_000;

/**
 * The focused composer's task. useComposers throws where the app gives this component no composer
 * source; whether it does is fixed for the life of the mount, so the hooks inside run in the same
 * order on every render either way.
 */
function useFocusedTask(): string | null {
  if (typeof useComposers !== "function") return null;
  try {
    return focusedTask(useComposers({ focused: true }) ?? []);
  } catch {
    return null;
  }
}

/** Renders nothing; reports the focused run's task when it changes, and every 30 seconds while it stays. */
export function FocusReport() {
  const task = useFocusedTask();
  const call = useRpc(runFocusRpc);
  const send = useRef(call);
  send.current = call;
  useEffect(() => {
    if (!task) return;
    const tell = () => void Promise.resolve(send.current?.({ task })).catch(() => undefined);
    tell();
    const timer = setInterval(tell, EVERY_MS);
    return () => clearInterval(timer);
  }, [task]);
  return null;
}
