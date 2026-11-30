// Tells hopkins which of its runs the app has in view, so a done run's tab is never closed under
// someone reading it. Paseo keeps each app's focused tab to itself (the daemon uses it for
// notifications; plugins cannot read it), but a plugin component can ask for the focused agent's
// composer, and a run's composer carries the run's metadata: its task id. Mounted with the sidebar
// row; renders nothing. An app without the composer API (or one that refuses it here) reports
// nothing, and the row is unaffected.

import { Component, useEffect, useRef, type ReactNode } from "react";
import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { runFocusRpc } from "../shared/rpc";

const TASK_KEY = "hopkins.task";
/** While a run stays in view, it is told again this often (the server holds the tab for two minutes after the last). */
const EVERY_MS = 30_000;

/** The task whose run the focused composer belongs to, if it is one of hopkins's runs. */
export function focusedTask(composers: readonly { context?: string; agent?: { metadata?: Readonly<Record<string, unknown>> } }[]): string | null {
  for (const c of composers) {
    const id = c.context === "agent" ? c.agent?.metadata?.[TASK_KEY] : undefined;
    if (typeof id === "string" && /^t_[a-z0-9]{1,40}$/i.test(id)) return id;
  }
  return null;
}

function Report() {
  const task = focusedTask(useComposers({ focused: true }));
  const call = useRpc(runFocusRpc);
  const send = useRef(call);
  send.current = call;
  useEffect(() => {
    if (!task) return;
    const tell = () => void send.current({ task }).catch(() => undefined);
    tell();
    const timer = setInterval(tell, EVERY_MS);
    return () => clearInterval(timer);
  }, [task]);
  return null;
}

class Quietly extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {}
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function FocusReport() {
  if (typeof useComposers !== "function") return null;
  return (
    <Quietly>
      <Report />
    </Quietly>
  );
}
