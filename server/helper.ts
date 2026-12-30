// hopkins where the chats use the hopkins on another computer (docs/design/computers.md). It keeps nothing:
// no reminders, no schedule, no conversation. It gives the chats here the same tools, and passes each call
// on to the other one, which listens to this computer over the connection its own Paseo holds to it. So
// nothing has to reach out from here, and no address or password of the other computer is needed.

import os from "node:os";
import type { PlaceView } from "../shared/calls";
import { callAnswerRpc, callsWatch, placeWatch, runFocusRpc } from "../shared/rpc";
import type { StartOptions } from "./app";
import { attachTools } from "./attach";
import { released, type Host } from "./host";
import { consoleLogger, errorText } from "./log";
import { HopkinsMcpServer } from "./mcp-server";
import type { PaseoApi } from "./paseo-link";
import { openThingsIn } from "./place";
import { Relay } from "./relay";
import { defaultDataDir } from "./store";
import { passedOn } from "./tools";

export function startHelper(server: Host, options: StartOptions = {}): () => void {
  const log = options.log ?? consoleLogger;
  const dataDir = options.dataDir ?? defaultDataDir();
  const home = os.homedir();
  const watchers = new Set<() => void>();
  const relay = new Relay(log, () => {
    for (const push of watchers) push();
  });

  // Only to look up the title of a chat that asks: any connection Paseo hands a hook will do.
  let api: PaseoApi | null = null;
  const mcp = new HopkinsMcpServer(passedOn((tool, args, agent) => relay.ask(tool, args, agent, home)), log, () => api, dataDir);
  void mcp
    .start()
    .then(() => log.info("tools ready; the chats here use the hopkins on another computer", { port: mcp.port }))
    .catch((err) => log.error("could not start the tools server", { error: errorText(err) }));
  attachTools(server, mcp, log, (paseo) => {
    api = paseo;
  });

  server.handle(callsWatch, async ({ by, memory }, { push, signal }) => {
    const letGo = relay.listen({ by, memory, push });
    if (!letGo) throw new Error("another hopkins already listens to the chats on this computer");
    await released(signal);
    letGo();
  });

  server.handle(callAnswerRpc, async ({ id, text, isError }) => ({ ok: relay.answer(id, { text, ...(isError ? { isError } : {}) }) }));

  // A run of the other hopkins that is read here is not closed under the reader.
  server.handle(runFocusRpc, async ({ task }) => {
    if (task) relay.inView(task);
    return { ok: true };
  });

  const left = openThingsIn(dataDir);
  server.handle(placeWatch, async (_input, { push, signal }) => {
    const send = () => void push({ helper: true, heard: relay.heard, open: left, computers: [] } satisfies PlaceView).catch(() => watchers.delete(send));
    watchers.add(send);
    send();
    await released(signal);
    watchers.delete(send);
  });

  return () => {
    mcp.stop();
    relay.stop();
  };
}
