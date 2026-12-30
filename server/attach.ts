// Gives each conversation hopkins's tools as it opens, in either role (roles.ts).

import type { Host } from "./host";
import { errorText, type Logger } from "./log";
import { MCP_SERVER_NAME, type HopkinsMcpServer } from "./mcp-server";
import type { PaseoApi } from "./paseo-link";
import { THREAD_LABEL } from "./thread-port";

// Providers whose sessions take an extra MCP server. Pi refuses MCP servers (the open
// would fail) and Antigravity takes none, so they are left alone.
const MCP_PROVIDERS = new Set(["claude", "codex", "opencode"]);

export function attachTools(server: Host, mcp: HopkinsMcpServer, log: Logger, adopt: (paseo: PaseoApi) => void): void {
  server.addHook("agent.open.before", async ({ request }, context) => {
    // Never throws: a failing session-open hook stops the agent from opening.
    try {
      adopt(context.paseo);
      if (request.purpose !== "interactive") return request;
      // The hopkins conversation carries its own entry from creation; adding ours would collide.
      // (A hook only sees what plugins add, not the agent's saved servers, so check the label.)
      if (request.labels?.[THREAD_LABEL] === "thread") return request;
      mcp.remember({ id: request.agentId, workspaceId: request.workspaceId, cwd: request.cwd, title: request.title, provider: request.provider });
      if (!MCP_PROVIDERS.has(request.provider) || !mcp.ready || request.mcpServers[MCP_SERVER_NAME]) return request;
      request.mcpServers[MCP_SERVER_NAME] = mcp.configFor(request.agentId);
      return request;
    } catch (err) {
      log.error("could not attach the hopkins tools", { error: errorText(err) });
      return undefined;
    }
  });
}
