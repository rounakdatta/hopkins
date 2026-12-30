import type { PluginServerContext } from "@getpaseo/plugin/server";
import { startRoles } from "./server/roles";

export default function hopkins(server: PluginServerContext) {
  return startRoles(server);
}
