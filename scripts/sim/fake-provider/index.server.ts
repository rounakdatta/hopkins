// Plain JavaScript on purpose (Paseo compiles this file as it is, so nothing has to be installed
// beside it). It registers one provider, `fakeagent`, that runs ../fake-agent.mjs as an ACP agent.
//
// A plugin cannot ask where its own folder is, so the daemon passes the agent's path in
// FAKE_AGENT_PATH; scripts/sim/env.sh sets it.
import { existsSync } from "node:fs";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

export default function fakeAgent(server) {
  const agent = process.env.FAKE_AGENT_PATH || "";
  const provider = runAcpProvider({
    id: "fakeagent",
    label: "Fake agent",
    description: "A scripted fake agent, for testing runs without real agents.",
    command: [process.execPath, agent || "fake-agent.mjs"],
  });
  server.registerProvider({
    ...provider,
    // hopkins's own conversation asks for a tool policy (its tools pre-approved). The ACP adapter
    // has none, so the fake agent says it has one and drops the policy: a fake agent asks nothing
    // anyway. This lets the hopkins conversation exist here, so a task's report really reaches it.
    async connect(request) {
      const real = await provider.connect({ ...request, capabilities: request.capabilities.filter((c) => c !== "permission.tool_policy") });
      const withPolicy = (caps) => (caps.includes("permission.tool_policy") ? caps : [...caps, "permission.tool_policy"]);
      return {
        version: real.version,
        capabilities: withPolicy(real.capabilities),
        send(input) {
          if (input && input.config && input.config.toolPolicy) {
            const { toolPolicy, ...config } = input.config;
            return real.send({ ...input, config });
          }
          return real.send(input);
        },
        onEvent(listener) {
          return real.onEvent((event) => listener(event && event.type === "session.opened" ? { ...event, capabilities: withPolicy(event.capabilities || []) } : event));
        },
        close: () => real.close(),
      };
    },
    // The launch check only looks at node itself; say plainly when the script is missing.
    async status() {
      if (existsSync(agent)) return { available: true };
      return {
        available: false,
        diagnostic: `FAKE_AGENT_PATH is ${agent ? `${agent}, which does not exist` : "not set"}. Start the daemon with scripts/sim/daemon.sh.`,
      };
    },
  });
  return () => {};
}
