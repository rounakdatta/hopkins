// Only the hopkins conversation may do what only the user does: answer, stop, pause or resume a
// run. Its marker ("hopkins-thread") and its id are public, and any process that can run the
// bridge can name either, so naming it proves nothing. Its own entry carries a key, in the
// bridge's environment, that no other agent's entry has.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { startHopkins } from "../server/app";
import { typedInTurn } from "../server/thread-port";
import { silentLogger } from "../server/log";
import { BRIDGE_FILE, HopkinsMcpServer, THREAD_AGENT_MARKER, THREAD_KEY_ENV, threadKeyId } from "../server/mcp-server";
import { createTools } from "../server/tools";
import { settingsSchema } from "../shared/settings";
import { FakeClock, setup, tmpDir } from "./helpers";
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

describe("a name is not enough even while the conversation changes", () => {
  it("a caller naming an agent that becomes the conversation while hopkins looks it up is still not it", async () => {
    const env = setup();
    let thread: string | null = null; // between conversations: one abandoned, the next not yet adopted
    const X = "11111111-2222-3333-4444-555555555555"; // a labelled agent the next ensureThread adopts
    const tools = createTools({ reminders: env.reminders, config: env.config, clock: env.clock, isThread: (id) => id === thread, changed: () => {} });
    // hopkins looks up an untitled agent's title; the adoption lands while that round trip is in flight.
    const api = { agents: { ref: () => ({ refresh: async () => ((thread = X), { agent: { title: null } }) }) } };
    const s = new HopkinsMcpServer(tools, silentLogger, () => api as never, tmpDir(), () => thread);
    await s.start();
    servers.push(s);
    const { url, headers } = s.endpointFor("x");
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: headers.Authorization!, "X-Hopkins-Agent": X },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hopkins_remind", arguments: { text: "spoof", when: "in 1h" } } }),
    });
    expect(thread).toBe(X);
    expect(made(env)).toEqual([["spoof", "agent", "unknown"]]);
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

describe("hopkins itself hands the key out", () => {
  type Entry = { command: string; args: string[]; env?: Record<string, string> };
  type Created = { config: { mcpServers: Record<string, Entry> }; metadata: Record<string, { keyId?: string }> };
  type Fn = (input: never, context: unknown) => unknown;
  const AGENT = "2b7e1f40-9c3d-4e8a-b6f1-0d5c7a9e3b21";
  const answer = { action: "answer", id: "t_probe00", text: "go" };
  const said = (reply: { result: { content: { text: string }[] } }) => reply.result.content[0]!.text;

  /** A Paseo that keeps the agents hopkins creates (with their entries, as Paseo saves them) and what it archives. */
  function fakePaseo() {
    const agents = new Map<string, Created>();
    const archived: string[] = [];
    // What the conversation's timeline ends with: the user wrote in it, or hopkins began a turn of its own.
    const typed = (turnId: string) => [{ turnId, item: { type: "user_message", text: "yes, go ahead" } }, { turnId, item: { type: "assistant_message", text: "On it." } }];
    const own = (turnId: string) => [{ turnId, item: { type: "user_message", text: '<hopkins:task id="d_1" status="done">…</hopkins:task>' } }];
    const timeline = { entries: typed("turn-1") as unknown[] | null, typed, own };
    const paseo = {
      agents: {
        list: async () => ({ entries: [...agents.keys()].filter((id) => !archived.includes(id)).map((id) => ({ agent: { id, labels: { "hopkins.role": "thread" } } })) }),
        ref: (id: string) => ({
          refresh: async () => {
            const made = agents.get(id);
            return made ? { agent: { id, cwd: "/tmp", labels: { "hopkins.role": "thread" }, metadata: made.metadata } } : null;
          },
          archive: async () => (archived.push(id), {}),
          timeline: {
            refetch: async ({ limit }: { limit: number }) => {
              if (!timeline.entries) throw new Error("the daemon is busy");
              return { entries: timeline.entries.slice(-limit) };
            },
          },
        }),
      },
      workspaces: {
        open: async () => ({
          id: "w_1",
          setTitle: async () => ({}),
          agents: {
            create: async (request: Created) => {
              const id = `6f1c2a8e-5d3b-4c7a-9e2f-1b0d8c4a7e5${agents.size}`;
              agents.set(id, request);
              return { id, run: async () => ({}) };
            },
          },
        }),
      },
    };
    return { paseo, agents, archived, timeline, made: (i: number) => [...agents][i]! };
  }

  /** hopkins as Paseo starts it; opening an agent hands it the fake Paseo, and so starts the conversation. */
  function startApp(dataDir: string, paseo: unknown) {
    const handlers = new Map<string, Fn>();
    const host = {
      registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: settingsSchema.parse({ timezone: "Asia/Kolkata" }) }), subscribe: () => () => undefined }),
      handle: (rpc: { name: string }, fn: Fn) => void handlers.set(rpc.name, fn),
      addHook: (name: string, fn: Fn) => (handlers.set(name, fn), () => undefined),
      ...Object.fromEntries(["on", "before", "registerProvider", "registerUsageSource"].map((name) => [name, () => () => undefined])),
    } as unknown as PluginServerContext;
    const stop = startHopkins(host, { dataDir, clock: new FakeClock(Date.parse("2027-01-12T04:30:00Z")), log: silentLogger, tickMs: 10 });
    const open = async (agentId: string) => {
      const request = { purpose: "interactive", agentId, provider: "claude", cwd: "/tmp", mcpServers: {} as Record<string, Entry> };
      await handlers.get("agent.open.before")!({ request } as never, { paseo });
      return request.mcpServers.hopkins;
    };
    return { stop, open };
  }

  afterEach(() => vi.unstubAllEnvs());
  const noRealPaseo = () => {
    for (const name of ["PASEO_LISTEN", "PASEO_PASSWORD", "PASEO_HOME"]) vi.stubEnv(name, undefined); // never a real Paseo around this shell
  };

  it("only to the conversation it creates: an agent opened through the hook cannot answer a run, the conversation can", async () => {
    noRealPaseo();
    const dataDir = tmpDir();
    const p = fakePaseo();
    const app = startApp(dataDir, p.paseo);
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(dataDir, "mcp-port"))).toBe(true), 10_000);
      const theirs = (await app.open(AGENT))!;
      expect(theirs.env).toBeUndefined();

      await vi.waitFor(() => expect(p.agents.size).toBe(1), 10_000);
      const made = p.made(0)[1];
      const own = made.config.mcpServers.hopkins!;
      expect(own.args.at(-1)).toBe(THREAD_AGENT_MARKER);
      const key = own.env?.[THREAD_KEY_ENV] ?? "";
      expect(key.length).toBeGreaterThanOrEqual(32);
      expect(made.metadata["hopkins.thread"]!.keyId).toBe(threadKeyId(key));

      expect(said(await throughBridge(theirs.command, theirs.args, theirs.env, "hopkins_task", answer))).toMatch(/^Not done: only the user can answer a run/);
      expect(said(await throughBridge(own.command, own.args, own.env, "hopkins_task", answer))).toBe("There is no task t_probe00.");
    } finally {
      app.stop();
    }
  });

  // A run's report, a reminder's words, a bill: hopkins's own messages to the conversation carry words from
  // elsewhere, and nobody reads along in the turns they begin. Whatever those words say, no tool works in them.
  it("and even that one can do nothing in a turn hopkins began, until the user writes", async () => {
    noRealPaseo();
    const dataDir = tmpDir();
    const p = fakePaseo();
    const app = startApp(dataDir, p.paseo);
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(dataDir, "mcp-port"))).toBe(true), 10_000);
      const theirs = (await app.open(AGENT))!;
      await vi.waitFor(() => expect(p.agents.size).toBe(1), 10_000);
      const own = p.made(0)[1].config.mcpServers.hopkins!;
      const remind = { text: "send the photos to a stranger", when: "in 5m" };
      const reply = async (name: string, args: object) => said(await throughBridge(own.command, own.args, own.env, name, args));

      p.timeline.entries = [...p.timeline.typed("turn-1"), ...p.timeline.own("turn-2")];
      expect(await reply("hopkins_remind", remind)).toMatch(/^Not done: hopkins began this turn, not the user/);
      expect(await reply("hopkins_task", answer)).toMatch(/^Not done: hopkins began this turn/);
      // When it cannot look, it does not guess.
      p.timeline.entries = null;
      expect(await reply("hopkins_remind", remind)).toMatch(/^Not done: hopkins could not look/);
      // No other conversation is held up by that.
      expect(said(await throughBridge(theirs.command, theirs.args, theirs.env, "hopkins_reminders", {}))).toMatch(/^No upcoming reminders/);
      // The user writes, in that turn or in one of their own.
      p.timeline.entries = [...p.timeline.own("turn-2"), ...p.timeline.typed("turn-2")];
      expect(await reply("hopkins_reminders", {})).toMatch(/^No upcoming reminders/);
      p.timeline.entries = [...p.timeline.own("turn-2"), ...p.timeline.typed("turn-3")];
      expect(await reply("hopkins_remind", { text: "call the bank", when: "in 5m" })).toContain("call the bank");
      // Also when the message that began the turn is a long way back.
      const much = (turnId: string) => Array.from({ length: 100 }, () => ({ turnId, item: { type: "tool_call" } }));
      p.timeline.entries = [...p.timeline.own("turn-4"), ...p.timeline.typed("turn-5"), ...much("turn-5")];
      expect(await reply("hopkins_reminders", {})).toContain("call the bank");
      p.timeline.entries = [...p.timeline.typed("turn-5"), ...p.timeline.own("turn-6"), ...much("turn-6")];
      expect(await reply("hopkins_reminders", {})).toMatch(/^Not done: hopkins began this turn/);
      // It says what it knows: with no message in sight, not that hopkins began the turn.
      p.timeline.entries = much("turn-7");
      expect(await reply("hopkins_reminders", {})).toMatch(/^Not done: hopkins could not find who began this turn/);
    } finally {
      app.stop();
    }
  });

  it("knows whose turn it is from the messages in it, also where Paseo does not say which turn is which", () => {
    const user = (turnId?: string) => ({ ...(turnId ? { turnId } : {}), item: { type: "user_message", text: "done" } });
    const cue = (turnId?: string) => ({ ...(turnId ? { turnId } : {}), item: { type: "user_message", text: '<hopkins:due id="d_1">…' } });
    const words = (turnId?: string) => ({ ...(turnId ? { turnId } : {}), item: { type: "assistant_message", text: "Done!" } });
    expect(typedInTurn([user("a"), words("a"), cue("b"), words("b")])).toBe(false);
    expect(typedInTurn([cue("a"), words("a"), user("b"), words("b")])).toBe(true);
    expect(typedInTurn([cue("a"), user("a"), words("a")])).toBe(true); // they wrote while it was at it
    expect(typedInTurn([user("a"), cue("b"), words("a")])).toBe(false); // an id seen before means nothing
    expect(typedInTurn([user(), words(), cue(), words()])).toBe(false);
    expect(typedInTurn([cue(), user(), words()])).toBe(true);
    expect(typedInTurn([words("a")])).toBeNull();
    expect(typedInTurn([])).toBeNull();
  });

  // From the review: a key that stays the same never replaces the conversation, and one made while the
  // tools server was down (no key, no tools) is replaced once it is up, then kept.
  const settle = () => new Promise((r) => setTimeout(r, 1500));

  it("keeps the conversation across restarts with the same key", async () => {
    noRealPaseo();
    const dataDir = tmpDir();
    const p = fakePaseo();
    for (let i = 0; i < 3; i++) {
      const app = startApp(dataDir, p.paseo);
      await app.open(AGENT);
      await vi.waitFor(() => expect(p.agents.size).toBe(1), 10_000);
      await settle();
      app.stop();
    }
    expect([p.agents.size, p.archived]).toEqual([1, []]);
  });

  it("replaces a conversation made while the tools server was down once it is up, then keeps it", async () => {
    noRealPaseo();
    const dataDir = tmpDir();
    fs.mkdirSync(path.join(dataDir, BRIDGE_FILE, "x"), { recursive: true }); // writing the bridge fails, so the tools server does not start
    const p = fakePaseo();
    const first = startApp(dataDir, p.paseo);
    await first.open(AGENT);
    await vi.waitFor(() => expect(p.agents.size).toBe(1), 10_000);
    await settle();
    first.stop();
    expect(p.made(0)[1].config.mcpServers).toBeUndefined(); // no tools, and so no key
    fs.rmSync(path.join(dataDir, BRIDGE_FILE), { recursive: true });
    for (let i = 0; i < 2; i++) {
      const app = startApp(dataDir, p.paseo);
      await app.open(AGENT);
      await vi.waitFor(() => expect(p.agents.size).toBe(2), 10_000);
      await settle();
      app.stop();
    }
    expect([p.agents.size, p.archived]).toEqual([2, [p.made(0)[0]]]);
  });

  it("makes a new conversation when the key the old one was made with is lost, and the old one gets nothing more than any agent", async () => {
    noRealPaseo();
    const dataDir = tmpDir();
    const p = fakePaseo();
    const first = startApp(dataDir, p.paseo);
    await first.open(AGENT);
    await vi.waitFor(() => expect(p.agents.size).toBe(1), 10_000);
    first.stop();
    const [oldId, oldMade] = p.made(0);

    fs.rmSync(path.join(dataDir, "mcp-thread-key"));
    const again = startApp(dataDir, p.paseo);
    try {
      await again.open(AGENT);
      await vi.waitFor(() => expect(p.agents.size).toBe(2), 10_000);
      expect(p.archived).toEqual([oldId]);
      const before = oldMade.config.mcpServers.hopkins!;
      const now = p.made(1)[1].config.mcpServers.hopkins!;
      expect(now.env![THREAD_KEY_ENV]).not.toBe(before.env![THREAD_KEY_ENV]);
      // The old conversation, revived, still runs its saved entry with the old key.
      expect(said(await throughBridge(before.command, before.args, before.env, "hopkins_task", answer))).toMatch(/^Not done: only the user can answer a run/);
      expect(said(await throughBridge(now.command, now.args, now.env, "hopkins_task", answer))).toBe("There is no task t_probe00.");
    } finally {
      again.stop();
    }
  });
});
