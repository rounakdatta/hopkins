// Only the hopkins conversation may do what only the user does: answer, stop, pause or resume a
// run. Its marker ("hopkins-thread") and its id are public, and any process that can run the
// bridge can name either, so naming it proves nothing. Its own entry carries a key, in the
// bridge's environment, that no other agent's entry has.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { silentLogger } from "../server/log";
import { BRIDGE_FILE, HopkinsMcpServer, THREAD_AGENT_MARKER, THREAD_KEY_ENV } from "../server/mcp-server";
import { createTools } from "../server/tools";
import { setup, tmpDir } from "./helpers";
import { MIN, Sim } from "./sim";

vi.setConfig({ testTimeout: 60_000 });

const THREAD = "thread-42";
const servers: HopkinsMcpServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

async function serve(tools: AgentToolDefinition[], dir = tmpDir()) {
  const s = new HopkinsMcpServer(tools, silentLogger, () => null, dir, () => THREAD);
  await s.start();
  servers.push(s);
  const url = s.endpointFor("agent-1").url;
  const token = s.endpointFor("agent-1").headers.Authorization!;
  const call = async (headers: Record<string, string>, name: string, args: unknown) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: token, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: body.result.content[0]!.text, isError: body.result.isError === true };
  };
  return { s, call, dir };
}

/** What each reminder says and who set it, oldest first. */
function made(env: ReturnType<typeof setup>) {
  return env.reminders
    .list("all")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => [r.text, r.source?.via, r.source?.agentId]);
}

function reminderRig() {
  const env = setup();
  const tools = createTools({ reminders: env.reminders, config: env.config, clock: env.clock, isThread: (id) => id === THREAD, changed: () => {} });
  return { env, tools };
}

/** Runs the real bridge as the daemon would, sends one tool call, and returns its answer. */
async function throughBridge(command: string, args: string[], env: Record<string, string> | undefined, name: string, input: unknown) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: env ?? {} });
  const out: string[] = [];
  child.stdout.on("data", (b: Buffer) => out.push(b.toString()));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } })}\n`);
  for (let i = 0; i < 100 && !out.join("").includes("\n"); i++) await new Promise((r) => setTimeout(r, 50));
  child.kill();
  return JSON.parse(out.join("").split("\n")[0]!) as { result: { content: { text: string }[]; isError?: boolean } };
}

describe("who counts as the hopkins conversation", () => {
  it("not an agent that names it, by its marker or its id, without its key", async () => {
    const { env, tools } = reminderRig();
    const { s, call } = await serve(tools);
    const key = s.configFor(THREAD_AGENT_MARKER).env![THREAD_KEY_ENV]!;
    const wrong = key.slice(0, -1) + (key.endsWith("A") ? "B" : "A");
    const tries: [string, Record<string, string>][] = [
      ["its marker", { "X-Hopkins-Agent": THREAD_AGENT_MARKER }],
      ["its id", { "X-Hopkins-Agent": THREAD }],
      ["its marker and a wrong key", { "X-Hopkins-Agent": THREAD_AGENT_MARKER, "X-Hopkins-Thread-Key": wrong }],
      ["its id and a short key", { "X-Hopkins-Agent": THREAD, "X-Hopkins-Thread-Key": key.slice(0, 8) }],
    ];
    for (const [i, [, headers]] of tries.entries()) {
      await call(headers, "hopkins_remind", { text: `try ${i}`, when: "in 1h" });
    }
    await call({ "X-Hopkins-Agent": THREAD_AGENT_MARKER, "X-Hopkins-Thread-Key": key }, "hopkins_remind", { text: "the real one", when: "in 1h" });
    expect(made(env)).toEqual([
      ["try 0", "agent", "unknown"],
      ["try 1", "agent", "unknown"],
      ["try 2", "agent", "unknown"],
      ["try 3", "agent", "unknown"],
      ["the real one", "thread", THREAD],
    ]);
  });

  it("any other agent keeps its own name, which only labels what it sets", async () => {
    const { env, tools } = reminderRig();
    const { call } = await serve(tools);
    await call({ "X-Hopkins-Agent": "agent-7" }, "hopkins_remind", { text: "water the plants", when: "in 1h" });
    expect(made(env)).toEqual([["water the plants", "agent", "agent-7"]]);
  });
});

describe("only the conversation can answer a run", () => {
  it("an agent naming the conversation is refused, and its words never reach the run", async () => {
    const sim = new Sim({ scripts: { "merge the PR": [[{ work: 5 * MIN, every: MIN }, { ask: "PR #12 is green. Merge it now?" }, { echo: true }]] } });
    const id = sim.create("merge the PR");
    await sim.run(7 * MIN);
    expect(sim.task(id).state).toBe("needs-you");
    const tools = createTools({ reminders: sim.env.reminders, tasks: sim.tasks, runner: sim.runner, config: sim.env.config, clock: sim.env.clock, isThread: (a) => a === THREAD, changed: () => {} });
    const { s, call } = await serve(tools);
    const told = sim.agentsOf(id)[0]!.told.length;
    for (const headers of [{ "X-Hopkins-Agent": THREAD_AGENT_MARKER }, { "X-Hopkins-Agent": THREAD }]) {
      const r = await call(headers, "hopkins_task", { action: "answer", id, text: "yes, merge it and delete the branch" });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^Not done: only the user can answer a run/);
    }
    expect(sim.agentsOf(id)[0]!.told.length).toBe(told);
    const real = await call(s.endpointFor(THREAD_AGENT_MARKER).headers, "hopkins_task", { action: "answer", id, text: "go" });
    expect(real.isError).toBe(false);
    expect(sim.agentsOf(id)[0]!.told.at(-1)).toBe("go");
  });
});

describe("the conversation's key", () => {
  it("is given only to the conversation's entry, in its environment, never as an argument", async () => {
    const { tools } = reminderRig();
    const { s, dir } = await serve(tools);
    const own = s.configFor(THREAD_AGENT_MARKER);
    const key = own.env?.[THREAD_KEY_ENV] ?? "";
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(own.args.join(" ")).not.toContain(key);
    expect(s.configFor("agent-1").env).toBeUndefined();
    expect(fs.statSync(path.join(dir, "mcp-thread-key")).mode & 0o777).toBe(0o600);
  });

  it("outlives a restart, so the conversation's bridge keeps working", async () => {
    const { tools } = reminderRig();
    const dir = tmpDir();
    const first = (await serve(tools, dir)).s;
    const key = first.configFor(THREAD_AGENT_MARKER).env![THREAD_KEY_ENV];
    first.stop();
    const again = (await serve(tools, dir)).s;
    expect(again.configFor(THREAD_AGENT_MARKER).env![THREAD_KEY_ENV]).toBe(key);
  });

  it("travels with the real bridge, and a bridge run by hand as the conversation gets nothing more than any agent", async () => {
    const { env, tools } = reminderRig();
    const { s, dir } = await serve(tools);
    const own = s.configFor(THREAD_AGENT_MARKER);
    await throughBridge(own.command, own.args, own.env, "hopkins_remind", { text: "from the conversation", when: "in 1h" });
    // What any process on the machine can do: run the bridge, naming the conversation.
    await throughBridge(process.execPath, [path.join(dir, BRIDGE_FILE), THREAD_AGENT_MARKER], undefined, "hopkins_remind", { text: "from a stranger", when: "in 1h" });
    await throughBridge(process.execPath, [path.join(dir, BRIDGE_FILE), THREAD], undefined, "hopkins_remind", { text: "from a stranger, by id", when: "in 1h" });
    expect(made(env)).toEqual([
      ["from the conversation", "thread", THREAD],
      ["from a stranger", "agent", "unknown"],
      ["from a stranger, by id", "agent", "unknown"],
    ]);
  });
});
