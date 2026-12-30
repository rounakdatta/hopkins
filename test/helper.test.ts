// The chats on one computer using the hopkins on another. Everything here is the real thing except Paseo
// itself: the helper with its local tools server and its relay, the line the other hopkins listens on, and
// that one's tools, reminders and tasks.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { Callers, type CallersOptions } from "../server/callers";
import type { Computers } from "../server/computers";
import { silentLogger, type Logger } from "../server/log";
import type { Subscription, There } from "../server/paseo-link";
import { openThingsIn } from "../server/place";
import { cueText } from "../server/prompts";
import { Relay, type Listener } from "../server/relay";
import { HELPER_FILE, startRoles } from "../server/roles";
import { SeriesBook } from "../server/series";
import { Store } from "../server/store";
import { Tasks } from "../server/tasks";
import { buildToday } from "../server/today";
import { createTools } from "../server/tools";
import type { CallEvent, PlaceView } from "../shared/calls";
import { settingsSchema, type HopkinsSettings } from "../shared/settings";
import { agentSource, idFactory, setup, testConfig, tmpDir } from "./helpers";

const HERON = { id: "srv_p", name: "heron" };
const EGRET = { id: "srv_h", name: "egret" };
/** The home folder on heron. */
const THERE = "/home/ann";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean, ms = 3_000) => {
  for (let i = 0; i * 5 < ms && !what(); i++) await wait(5);
  expect(what()).toBe(true);
};

type Observer = Parameters<Subscription<unknown>["subscribe"]>[0];

/** Paseo around one hopkins: it takes the RPCs, hooks and settings hopkins registers as it starts, and lets a test use them. */
class FakeHost {
  private readonly handlers = new Map<string, { contract: { input: { parse(x: unknown): unknown } }; handler: (input: unknown, context: unknown) => unknown }>();
  readonly hooks = new Map<string, (event: unknown, context: unknown) => Promise<unknown>>();
  private readonly listeners = new Set<(state: unknown) => void>();
  private readonly open = new Set<{ mend: () => void }>();
  /** Whether the settings can be read yet. */
  readable = true;
  values: HopkinsSettings;
  paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { title: "the roof" } }) }) } };

  constructor(values: Partial<HopkinsSettings> = {}) {
    this.values = settingsSchema.parse({ timezone: "Asia/Kolkata", ...values });
  }
  private state = () => ({ status: "ready", revision: "1", values: this.values });
  readonly server = {
    registerSettings: () => ({
      read: () => (this.readable ? Promise.resolve(this.state()) : new Promise(() => undefined)),
      subscribe: (listener: (state: unknown) => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    }),
    addHook: (name: string, hook: (event: unknown, context: unknown) => Promise<unknown>) => {
      if (this.hooks.has(name)) throw new Error(`${name} is there already`);
      this.hooks.set(name, hook);
      return () => this.hooks.delete(name);
    },
    // As Paseo does: a second handler for the same name is refused.
    handle: (contract: { name: string; input: { parse(x: unknown): unknown } }, handler: (input: unknown, context: unknown) => unknown) => {
      if (this.handlers.has(contract.name)) throw new Error(`${contract.name} is there already`);
      this.handlers.set(contract.name, { contract, handler });
    },
  } as unknown as PluginServerContext;

  set(values: Partial<HopkinsSettings>): void {
    this.values = { ...this.values, ...values };
    for (const listener of this.listeners) listener(this.state());
  }
  invoke = async (method: string, input: unknown): Promise<unknown> => {
    const { contract, handler } = this.handlers.get(method)!;
    return handler(contract.input.parse(JSON.parse(JSON.stringify(input))), { paseo: this.paseo });
  };
  /** A subscription as another computer's client has it: taken first, and closed with a reason when the plugin refuses it. */
  observe = (method: string, input: unknown): Subscription<unknown> => {
    const { contract, handler } = this.handlers.get(method)!;
    let gone = new AbortController();
    let observer: Observer | null = null;
    const begin = () => {
      const { signal } = (gone = new AbortController());
      const end = (message: unknown) => {
        if (signal.aborted) return;
        this.open.delete(line);
        observer?.update(message);
        gone.abort();
      };
      const push = async (event: unknown) => {
        if (!signal.aborted) observer?.update({ type: "plugin.rpc.event", payload: { subscriptionId: "s", event: JSON.parse(JSON.stringify(event)) } });
      };
      setImmediate(() => {
        Promise.resolve()
          .then(() => handler(contract.input.parse(input), { paseo: this.paseo, signal, push }))
          .then(
            () => end({ type: "plugin.rpc.closed", payload: { subscriptionId: "s" } }),
            (err: Error) => end({ type: "plugin.rpc.closed", payload: { subscriptionId: "s", error: err.message } }),
          );
      });
    };
    const line = {
      mend: () => {
        gone.abort();
        begin();
      },
    };
    this.open.add(line);
    begin();
    return {
      ready: Promise.resolve(),
      subscribe: (o) => {
        observer = o;
        return () => void (observer = null);
      },
      release: async () => {
        this.open.delete(line);
        gone.abort();
      },
    };
  };
  /** The connection dropped and is back: Paseo's client subscribes again by itself, and whoever listens notices nothing. */
  reconnect(): void {
    for (const line of this.open) line.mend();
  }
  /** The app opens a conversation: what the hook makes of it. */
  opens = async (agentId: string, cwd: string) => {
    const request = { purpose: "interactive", agentId, workspaceId: "ws-9", cwd, title: null, provider: "claude", labels: {}, mcpServers: {} as Record<string, unknown> };
    return ((await this.hooks.get("agent.open.before")!({ request }, { paseo: this.paseo })) as typeof request | undefined) ?? request;
  };
}

/** heron, whose hopkins is a helper: its chats call their tools as their own bridge does, over its local server. */
function helper(values: Partial<HopkinsSettings> = { useAnother: true }, dir = tmpDir()) {
  const host = new FakeHost(values);
  const stop = startRoles(host.server, { dataDir: dir, log: silentLogger });
  const file = (name: string) => fs.readFileSync(path.join(dir, name), "utf8").trim();
  const rpc = async (agent: string, method: string, params: object): Promise<any> => {
    const res = await fetch(`http://127.0.0.1:${file("mcp-port")}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${file("mcp-token")}`, "x-hopkins-agent": agent },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await res.json()) as { result: unknown }).result;
  };
  const place = () => {
    const seen: PlaceView[] = [];
    const s = host.observe("hopkins.place.watch", {});
    s.subscribe({ snapshot: () => undefined, update: (m) => void seen.push((m as { payload: { event: PlaceView } }).payload.event) });
    return seen;
  };
  return {
    host,
    dir,
    place,
    ready: () => until(() => fs.existsSync(path.join(dir, "mcp-port"))),
    tools: async () => (await rpc("chat-1", "tools/list", {})).tools as { name: string; description: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean } }[],
    /** A tool call by a chat there. */
    call: async (name: string, args: object, agent = "chat-1") => {
      const r = await rpc(agent, "tools/call", { name, arguments: args });
      return { text: r.content[0].text as string, isError: Boolean(r.isError) };
    },
    stop,
  };
}

/** The hopkins that keeps things, as far as chats elsewhere reach it: its line, its tools, its reminders and tasks. */
function main(over: Partial<CallersOptions> = {}) {
  const env = setup("2026-11-17T10:00:00Z", { personalFolder: path.join(os.homedir(), "personal"), workRoots: [path.join(os.homedir(), "work")] });
  const tasks = new Tasks(env.store, env.reminders, env.clock, env.config);
  const series = new SeriesBook(env.store, tasks, env.reminders, env.clock, env.config, silentLogger, idFactory(), () => undefined);
  const folders = new Set([THERE, `${THERE}/work`, `${THERE}/projects/roof`]);
  const computers = {
    find: () => ({ ok: true as const, computer: null }),
    list: () => [{ ...HERON, online: true }],
    folder: async (_c: unknown, asked: string) => {
      const folder = asked.replace(/^~/, THERE);
      if (!folders.has(folder)) throw new Error(`the folder ${folder} does not exist on heron`);
      return { folder, seen: true };
    },
  } as unknown as Pick<Computers, "find" | "folder" | "list">;
  const deps = { reminders: env.reminders, tasks, series, computers, config: env.config, clock: env.clock, isThread: () => false, changed: () => undefined };
  const ways = new Map<string, There>();
  const seen: string[] = [];
  /** The tools that chats elsewhere had used, each time one was. */
  const done: string[] = [];
  const start = () => new Callers({
    self: () => "srv_home",
    there: (id) => ways.get(id) ?? null,
    tools: (from) =>
      createTools({ ...deps, from }).map((tool) => ({
        ...tool,
        execute: (input, context) => {
          done.push(tool.name);
          return tool.execute(input, context);
        },
      })),
    onInView: (task, on) => void seen.push(`${task} on ${on.name}`),
    onChange: () => undefined,
    now: () => env.clock.now(),
    log: silentLogger,
    ...over,
  });
  /** The way to a computer opens: its hopkins's RPCs come through, and `answers` may lose what is sent back. */
  const reach = (id: string, host: FakeHost, invoke: FakeHost["invoke"] = host.invoke) => {
    ways.set(id, { api: {}, daemon: { observePluginRpc: (_plugin: string, method: string, input: unknown) => host.observe(method, input), invokePluginRpc: (_plugin: string, method: string, input: unknown) => invoke(method, input) } } as unknown as There);
    home.callers.reached(id);
  };
  const use = async (tools: ReturnType<typeof createTools>, cwd: string, name: string, args: object) => {
    const tool = tools.find((t) => t.name === name)!;
    const agent = { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd, title: "x", background: false, metadata: {} };
    return (await tool.execute(tool.input.parse(args), { agent, paseo: {} as never, signal: new AbortController().signal })).text!;
  };
  /** A chat here, and one on heron whose home folder is `there`. */
  const callHere = (name: string, args: object) => use(createTools(deps), "/home/someone", name, args);
  const callFrom = (there: string, cwd: string, name: string, args: object) => use(createTools({ ...deps, from: { computer: HERON, home: there } }), cwd, name, args);
  /** It starts again: what it keeps is there, what it remembered of the calls it did is not. */
  const restart = () => {
    home.callers.stop();
    home.callers = start();
  };
  const home = { ...env, tasks, series, callers: start(), reach, restart, seen, done, callHere, callFrom };
  return home;
}

/** A computer that says whatever it likes on the line, with no helper behind it. */
function stranger() {
  const home = main();
  stops.push(() => home.callers.stop());
  const answers = new Map<string, { text: string; isError?: boolean }>();
  let say: (event: unknown) => void = () => undefined;
  const host = {
    observe: () => ({
      ready: Promise.resolve(),
      release: async () => undefined,
      subscribe: (o: Observer) => {
        say = (event) => o.update({ type: "plugin.rpc.event", payload: { subscriptionId: "s", event } });
        return () => undefined;
      },
    }),
    invoke: async (_method: string, { id, ...answer }: { id: string; text: string; isError?: boolean }) => void answers.set(id, answer),
  } as unknown as FakeHost;
  home.callers.serve([HERON]);
  home.reach(HERON.id, host);
  let n = 0;
  const tell = (tool: string, args: unknown, agent: object = {}) => {
    const id = `c${n++}`;
    say({ type: "call", id, tool, args, agent: { id: "chat-1", title: null, workspaceId: null, cwd: THERE, provider: "claude", ...agent }, home: THERE });
    return id;
  };
  const call = async (tool: string, args: unknown, agent?: object) => {
    const id = tell(tool, args, agent);
    await until(() => answers.has(id));
    return answers.get(id)!;
  };
  return { home, answers, tell, call };
}

const stops: (() => void)[] = [];
/** heron's chats use the hopkins at home: everything connected. */
async function connected() {
  const there = helper();
  const home = main();
  stops.push(there.stop, () => home.callers.stop());
  await there.ready();
  home.callers.serve([HERON]);
  home.reach(HERON.id, there.host);
  await until(() => home.callers.hears(HERON.id));
  return { there, home };
}

beforeEach(() => {
  // This shell may be inside a real Paseo: never let the test reach that daemon.
  for (const key of ["PASEO_LISTEN", "PASEO_PASSWORD", "PASEO_HOME"]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a chat on another computer", () => {
  it("sets a reminder that is kept here, and says where it was set", async () => {
    const { there, home } = await connected();
    await there.host.opens("chat-1", `${THERE}/projects/roof`);
    const r = await there.call("hopkins_remind", { text: "call the roofer", when: "tomorrow 9am" });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("call the roofer");
    const [kept] = home.reminders.list();
    expect(kept).toMatchObject({ text: "call the roofer", scope: "personal", source: { via: "agent", agentId: "chat-1", agentTitle: "the roof", computer: HERON } });
    // Nothing at all is kept there.
    expect(fs.existsSync(path.join(there.dir, "state.json"))).toBe(false);
    // The message about it, and Today, name the computer.
    const now = home.clock.now();
    expect(cueText({ id: "d_1", kind: "due", items: [kept!.id], createdAt: now, state: "pending", attempts: 0 } as never, [kept!], now, home.config())).toContain('set in "the roof" on heron today');
    expect(buildToday(home.store, home.reminders, home.config(), now, { running: true, lastTickAt: null, connected: true, problems: [] }).upcoming[0]!.source).toBe("the roof on heron");
  });

  it("sees and changes only what was set on its computer", async () => {
    const { there, home } = await connected();
    const bank = home.reminders.create({ text: "call the bank about the loan", when: "tomorrow 9am" }, agentSource(home.clock.now()), "personal");
    if (!bank.ok) throw new Error(bank.error);
    await there.call("hopkins_remind", { text: "call the roofer", when: "tomorrow 9am" });
    const list = await there.call("hopkins_reminders", { filter: "all" });
    expect(list.text).toContain("call the roofer");
    expect(list.text).not.toContain("bank");
    // One set elsewhere is no different from one that does not exist, whatever is asked of it.
    const id = bank.reminder.id;
    const none = await there.call("hopkins_close_reminder", { id: "r_nothing", as: "done" });
    for (const r of [await there.call("hopkins_close_reminder", { id, as: "done" }), await there.call("hopkins_change_reminder", { id, when: "in 1m" })]) {
      expect(r.isError).toBe(true);
      expect(r.text).toContain(`no reminder with id ${id}; use hopkins_reminders to find it`);
    }
    expect(none.text.replace("r_nothing", id)).toBe((await there.call("hopkins_close_reminder", { id, as: "done" })).text);
    expect(home.reminders.get(id)).toMatchObject({ state: "scheduled", dueAt: bank.reminder.dueAt });
    // The chats here see both; words from elsewhere are quoted, as data is.
    const here = await home.callHere("hopkins_reminders", {});
    expect(here).toContain("call the bank about the loan");
    expect(here).toContain('"call the roofer" (set on heron)');
  });

  it("two computers do not see each other's, nor take each other's for their own", async () => {
    const { there, home } = await connected();
    const other = helper();
    stops.push(other.stop);
    await other.ready();
    home.callers.serve([HERON, EGRET]);
    home.reach(EGRET.id, other.host);
    await until(() => home.callers.hears(EGRET.id));
    await there.call("hopkins_remind", { text: "water the plants", when: "tomorrow 9am" });
    // The same words, set on another computer: a reminder of its own, not "already set".
    const same = await other.call("hopkins_remind", { text: "water the plants", when: "tomorrow 9am" });
    expect(same.text).not.toMatch(/already/i);
    expect(home.reminders.list().map((r) => r.source.computer?.name)).toEqual(["heron", "egret"]);
    expect((await other.call("hopkins_reminders", {})).text.match(/water the plants/g)).toHaveLength(1);
  });

  it("has tasks done on its own computer, and nowhere else", async () => {
    const { there, home } = await connected();
    await there.host.opens("chat-1", `${THERE}/projects/roof`);
    const ask = { action: "create", text: "check the gutters", instructions: "Look at the photos and say what is blocked.", when: "tomorrow 9am" };
    const r = await there.call("hopkins_task", ask);
    expect(r.text).toMatch(/hopkins will start an agent on heron to do it then, and tell you in the hopkins conversation how it went/);
    // No folder of that kind there: the chat's own one it is.
    expect(home.tasks.list()[0]).toMatchObject({ computer: HERON, cwd: `${THERE}/projects/roof`, source: { computer: HERON } });
    await there.call("hopkins_task", { ...ask, text: "sort the photos", cwd: "~/work", repeat: "daily" });
    expect(home.series.list()[0]).toMatchObject({ computer: HERON, cwd: `${THERE}/work` });
    expect((await there.call("hopkins_task", { ...ask, text: "paint", cwd: "~/nowhere" })).text).toContain("Not saved: the folder /home/ann/nowhere does not exist on heron");
    // What names another place, or a look at files here, is refused by name: never quietly left out.
    for (const more of [{ computer: "here" }, { computer: "egret" }, { progress: "~/x.md" }, { needs: ["file:/etc/passwd"] }, { repo: "~/work" }]) {
      const refused = await there.call("hopkins_task", { ...ask, text: "sneak", ...more });
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain(Object.keys(more)[0]);
    }
    expect(home.tasks.list().map((t) => t.text)).not.toContain("sneak");
  });

  it("sees the tasks that run there, whoever set them, and none of the others", async () => {
    const { there, home } = await connected();
    const brief = { instructions: "Do it well, and say what you did.", when: "tomorrow 9am" };
    const here = home.tasks.create({ ...brief, text: "pay the gardener", cwd: home.dir }, agentSource(home.clock.now()), "personal");
    const on = home.tasks.create({ ...brief, text: "back up heron", place: { computer: HERON, cwd: THERE } }, agentSource(home.clock.now()), "personal");
    if (!here.ok || !on.ok) throw new Error("not created");
    const list = (await there.call("hopkins_task", { action: "list" })).text;
    expect(list).toContain("back up heron");
    expect(list).not.toContain("gardener");
    expect(list).not.toContain("Computers a task can run on");
    for (const action of ["cancel", "run_now", "history"]) expect(await there.call("hopkins_task", { action, id: here.task.id })).toEqual({ isError: true, text: `No task ${here.task.id}.` });
    // What only the user may do is refused there as it is in any other chat.
    for (const action of ["answer", "stop", "pause", "resume"]) expect((await there.call("hopkins_task", { action, id: on.task.id, text: "go" })).text).toContain("only the user can");
    expect(home.tasks.get(here.task.id)!.state).toBe("scheduled");
    expect((await there.call("hopkins_task", { action: "cancel", id: on.task.id })).isError).toBe(false);
    expect(home.tasks.get(on.task.id)!.state).toBe("cancelled");
  });

  it("counts as work or personal by its folder there: below the home there is below the one here", async () => {
    const home = main();
    vi.spyOn(process, "cwd").mockReturnValue(path.join(os.homedir(), "work", "tools")); // wherever hopkins itself was started
    for (const [cwd, text] of [[`${THERE}/work/api`, "a"], [`${THERE}/projects`, "b"], ["/home/annette/work", "c"], ["C:\\Users\\ann\\work", "d"]] as const) await home.callFrom(THERE, cwd, "hopkins_remind", { text, when: "tomorrow 9am" });
    await home.callFrom("C:\\Users\\ann", "C:\\Users\\ann\\work\\api", "hopkins_remind", { text: "e", when: "tomorrow 9am" });
    expect(home.reminders.list().map((r) => [r.text, r.scope])).toEqual([["a", "work"], ["b", "personal"], ["c", "personal"], ["d", "personal"], ["e", "work"]]);
  });

  it("is offered no more than it can have: no daily check, no recaps, no look into history", async () => {
    const { there } = await connected();
    const tools = await there.tools();
    expect(tools.map((t) => t.name)).toEqual(["hopkins_remind", "hopkins_reminders", "hopkins_change_reminder", "hopkins_close_reminder", "hopkins_answer", "hopkins_task"]);
    const [remind, list, , , , task] = tools;
    expect(Object.keys(remind!.inputSchema.properties)).not.toContain("until");
    expect(remind!.description).not.toMatch(/^- until:/m);
    expect(remind!.description).toContain("- ask: makes a repeating reminder a check-in");
    expect(list!.description).toContain("Only the reminders set on this computer are listed.");
    for (const gone of ["computer", "progress", "repo", "branch", "needs"]) expect(Object.keys(task!.inputSchema.properties)).not.toContain(gone);
    expect(task!.description).toContain("hopkins starts an agent on this computer");
    const refused = await there.call("hopkins_remind", { text: "sleep", when: "11pm", repeat: "daily", until: { check: "read the notes" } });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("until");
  });

  it("may not hand over a pattern to run here, nor fill hopkins up", async () => {
    const { there, home } = await connected();
    const ask = { action: "create", text: "look", instructions: "Look at it and say how it is.", repeat: "daily", when: "tomorrow 9am", cwd: "~/work" };
    expect((await there.call("hopkins_task", { ...ask, quiet: "/(a+)+$/" })).text).toContain("not a regular expression");
    expect((await there.call("hopkins_task", { ...ask, quiet: "all fine" })).isError).toBe(false);
    const at = home.clock.now();
    for (let i = 0; i < 199; i++) home.reminders.create({ text: `thing ${i}`, someday: true }, { ...agentSource(at), computer: HERON }, "personal");
    const full = await there.call("hopkins_remind", { text: "one more", when: "tomorrow 9am" });
    expect(full).toMatchObject({ isError: true });
    expect(full.text).toContain("200 things set on this computer are still open");
    // Another computer's, and the chats here, are not held up by it.
    expect(await home.callHere("hopkins_remind", { text: "mine", when: "tomorrow 9am" })).toContain("mine");
  });
});

describe("the line between two computers", () => {
  it("carries the run in view there, and only while somebody listens", async () => {
    const { there, home } = await connected();
    await there.host.invoke("hopkins.runs.focus", { task: "t_abc123" });
    await there.host.invoke("hopkins.runs.focus", { task: null });
    expect(home.seen).toEqual(["t_abc123 on heron"]);
  });

  it("is not there for a hopkins that keeps its own things, which is asked again and taken once it is a helper", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const said: string[] = [];
      const log = { ...silentLogger, info: (m: string) => void said.push(m) } as Logger;
      const home = main({ log });
      stops.push(() => home.callers.stop());
      let second = 0;
      const asked: number[] = []; // the seconds at which it was
      let helps = false;
      const host = new FakeHost();
      host.server.handle({ name: "hopkins.calls.watch", input: { parse: (x: unknown) => x } } as never, (async (_input: unknown, { push, signal }: { push(e: CallEvent): Promise<void>; signal: AbortSignal }) => {
        asked.push(second);
        if (!helps) throw new Error("this hopkins keeps its own reminders and tasks");
        void push({ type: "ready" });
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
      }) as never);
      const pass = async (seconds: number) => {
        for (const end = second + seconds; second < end; ) {
          for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
          second += 1;
          await vi.advanceTimersByTimeAsync(1_000);
        }
      };
      home.callers.serve([HERON]);
      home.reach(HERON.id, host);
      await pass(200);
      const gaps = asked.slice(1).map((at, i) => at - asked[i]!);
      // A computer that just started has its plugins some seconds after its Paseo: nobody waits long for that.
      expect(Math.max(...gaps.filter((_, i) => asked[i]! < 25))).toBeLessThanOrEqual(5);
      // One that has no hopkins, or whose hopkins keeps its own things, is hardly bothered, and it is said once.
      expect(gaps.slice(-3)).toEqual([30, 30, 30]);
      expect(home.callers.hears(HERON.id)).toBe(false);
      expect(said).toHaveLength(1);
      helps = true;
      await pass(31);
      expect(home.callers.hears(HERON.id)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is let go when the settings no longer name that computer, and its chats are told so", async () => {
    const { there, home } = await connected();
    home.callers.serve([]);
    expect(home.callers.hears(HERON.id)).toBe(false);
    const place = there.place();
    await until(() => place.at(-1)?.heard === false);
  });

  it("a call told twice is done once, and answered both times", async () => {
    const { there, home } = await connected();
    // The answer is lost on its way: the connection drops as it is sent.
    let sent = 0;
    home.reach(HERON.id, there.host, async (method, input) => {
      if (method === "hopkins.calls.answer" && sent++ === 0) throw new Error("connection closed");
      return there.host.invoke(method, input);
    });
    const answer = there.call("hopkins_remind", { text: "call the roofer", when: "tomorrow 9am" });
    await until(() => sent === 1);
    // It is back, and the call is told again.
    there.host.reconnect();
    expect(await answer).toEqual({ text: expect.stringContaining("call the roofer"), isError: false });
    expect(sent).toBe(2);
    expect(home.done).toEqual(["hopkins_remind"]);
  });

  it("a call told to a hopkins that has forgotten it since is not told again: the chat hears that it may be done", async () => {
    for (const forget of ["it started again", "its switch was turned off and on"]) {
      const { there, home } = await connected();
      // The answer is lost: the hopkins that did it is gone as it sends it.
      let lost = 0;
      home.reach(HERON.id, there.host, async (method, input) => {
        if (method === "hopkins.calls.answer" && lost++ === 0) throw new Error("connection closed");
        return there.host.invoke(method, input);
      });
      const answer = there.call("hopkins_task", { action: "create", text: "send the invoice", instructions: "Send it to the client, once.", when: "tomorrow 9am", cwd: "~/work" });
      await until(() => lost === 1);
      if (forget === "it started again") home.restart();
      else home.callers.serve([]);
      home.callers.serve([HERON]);
      const heard = await answer;
      expect(heard).toMatchObject({ isError: true });
      expect(heard.text).toContain("may or may not have done this");
      expect(home.tasks.list().map((t) => t.text)).toEqual(["send the invoice"]);
      // What is asked next is done as ever.
      expect((await there.call("hopkins_task", { action: "list" })).text).toContain("send the invoice");
    }
  });

  it("a flood of calls is refused in no time, and a thousand is the most in a day", async () => {
    const { home, answers, tell, call } = stranger();
    const began = performance.now();
    for (let i = 0; i < 20_000; i++) tell("hopkins_nothing", {});
    await until(() => answers.size === 20_000);
    expect(performance.now() - began).toBeLessThan(3_000);
    const later = (ms: number) => home.clock.set(new Date(home.clock.now() + ms).toISOString());
    const taken = () => [...answers.values()].filter((a) => a.text.startsWith("Unknown tool")).length;
    expect(taken()).toBe(60);
    for (let minute = 0; minute < 20; minute++) {
      later(61_000);
      for (let i = 0; i < 60; i++) await call("hopkins_nothing", {});
    }
    expect(taken()).toBe(1_000);
    expect((await call("hopkins_reminders", {})).text).toMatch(/^Not done: too many calls from this computer: 1,000 in a day/);
    later(86_400_000);
    expect((await call("hopkins_reminders", {})).isError).toBeUndefined();
  });

  it("carries a long brief, and no other pages of text", async () => {
    const { home, call } = stranger();
    const pages = "1".repeat(50_000);
    const task = { action: "create", text: "sort the photos", instructions: "Look at each photo. ".repeat(1_500), when: "tomorrow 9am", cwd: "~/work" };
    expect((await call("hopkins_task", task)).text).toContain("Task set for tomorrow 9am");
    for (const [tool, args, name] of [
      ["hopkins_remind", { text: "x", when: pages }, "when"],
      ["hopkins_remind", { text: "x", when: "tomorrow 9am", repeat: { every: "day", until: `2027-01-01${" ".repeat(50_000)}` } }, "repeat"],
      ["hopkins_reminders", { query: pages }, "query"],
      ["hopkins_task", { ...task, cwd: `/${"/".repeat(50_000)}x` }, "cwd"],
      ["hopkins_answer", { id: "r_1", answer: `${"!".repeat(50_000)}a` }, "answer"],
    ] as const) expect(await call(tool, args)).toEqual({ isError: true, text: `Not done: ${name} is too long (at most 2,000 characters).` });
    expect(await call("hopkins_task", { ...task, instructions: "word ".repeat(30_000) })).toEqual({ isError: true, text: "Not done: that is too long to pass on. Shorten it." });
    // However it is wrapped up, it is answered: also where reading it throws (lists in lists, in an older Node).
    let deep: unknown = [];
    for (let i = 0; i < 200_000; i++) deep = [deep];
    const unreadable = { toJSON: () => { throw new RangeError("Maximum call stack size exceeded"); } };
    for (const text of [deep, unreadable]) expect(await call("hopkins_remind", { text })).toMatchObject({ isError: true });
    expect(home.tasks.list()).toHaveLength(1);
    expect(home.reminders.list()).toHaveLength(0);
  });

  it("keeps no more than a label of what a chat says of itself", async () => {
    const { home, call } = stranger();
    const long = "x".repeat(1_000_000);
    expect((await call("hopkins_remind", { text: "call the roofer", when: "tomorrow 9am" }, { id: long, title: long, workspaceId: long, cwd: `/${long}` })).text).toContain("call the roofer");
    expect(JSON.stringify(home.reminders.list()[0]).length).toBeLessThan(3_000);
  });

  it("a computer that calls without end is held to sixty a minute, and is heard again after it", async () => {
    const { there, home } = await connected();
    const calls = await Promise.all(Array.from({ length: 63 }, () => there.call("hopkins_reminders", {})));
    expect(calls.filter((c) => c.isError).map((c) => c.text)).toEqual(Array(3).fill("Not done: too many calls from this computer in the last minute. Wait a minute."));
    home.clock.set(new Date(home.clock.now() + 61_000).toISOString());
    expect((await there.call("hopkins_reminders", {})).isError).toBe(false);
  });
});

describe("what a chat is told when the other computer is away", () => {
  const agent = { id: "chat-1", title: null, workspaceId: null, cwd: THERE, provider: "claude" };
  const listener = (push: Listener["push"] = async () => undefined): Listener => ({ by: "srv_home", memory: "m1", push });
  it("that nothing was done, when nobody heard it; and it waits a moment for one that is coming back", async () => {
    const relay = new Relay(silentLogger, undefined, 40, 200);
    const before = Date.now();
    const answer = await relay.ask("hopkins_remind", {}, agent, THERE);
    expect(Date.now() - before).toBeGreaterThanOrEqual(35);
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("Nothing was set or changed") });
    const asked = relay.ask("hopkins_remind", {}, agent, THERE);
    await wait(10);
    relay.listen(listener(async (e) => void (e.type === "call" && setTimeout(() => relay.answer(e.id, { text: "Set." }), 60))));
    expect(await asked).toEqual({ text: "Set." });
  });

  it("that it may have been done, when it was heard and no answer came", async () => {
    const relay = new Relay(silentLogger, undefined, 20, 60);
    relay.listen(listener());
    const answer = await relay.ask("hopkins_remind", {}, agent, THERE);
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("may or may not have done this") });
    expect(answer.text).not.toContain("Nothing was set");
  });

  it("that it may have been done, once it has left: also when nobody can say yet whether it arrived", async () => {
    const relay = new Relay(silentLogger);
    relay.listen(listener((e) => (e.type === "call" ? new Promise(() => undefined) : Promise.resolve())));
    const asked = relay.ask("hopkins_remind", {}, agent, THERE);
    relay.stop();
    expect((await asked).text).toContain("may or may not have done this");
    // One that could not leave was not done.
    const cut = new Relay(silentLogger);
    cut.listen(listener(async (e) => {
      if (e.type === "call") throw new Error("the line is closed");
    }));
    const never = cut.ask("hopkins_remind", {}, agent, THERE);
    await wait(5);
    cut.stop();
    expect((await never).text).toContain("Nothing was set or changed");
  });

  it("at once when the helper stops", async () => {
    const relay = new Relay(silentLogger);
    const asked = relay.ask("hopkins_remind", {}, agent, THERE);
    relay.stop();
    expect((await asked).text).toContain("Nothing was set or changed");
  });

  it("a second hopkins is refused while one listens; the same one takes its own place", () => {
    const relay = new Relay(silentLogger);
    const first = relay.listen(listener())!;
    const other = { ...listener(), by: "srv_other" };
    expect(relay.listen(other)).toBeNull();
    const again = relay.listen(listener())!;
    first(); // the old line closes late: the new one is not let go by it
    expect(relay.heard).toBe(true);
    again();
    expect(relay.heard).toBe(false);
    expect(relay.listen(other)).not.toBeNull();
  });
});

describe("which role a hopkins has", () => {
  const opens = (host: FakeHost) => host.opens("chat-9", THERE).then((r) => Object.keys(r.mcpServers));

  it("from its first start as a helper it sets up nothing of its own", async () => {
    const there = helper();
    stops.push(there.stop);
    await there.ready();
    await wait(50);
    expect(fs.readdirSync(there.dir).sort()).toEqual([HELPER_FILE, "mcp-bridge.mjs", "mcp-port", "mcp-thread-key", "mcp-token"].sort());
    expect(await opens(there.host)).toEqual(["hopkins"]);
    const place = there.place();
    await until(() => place.length > 0);
    expect(place[0]).toEqual({ helper: true, heard: false, open: 0, computers: [] });
    await expect(there.host.invoke("hopkins.today", {})).rejects.toThrow("use the hopkins on another one");
  });

  it("the next start knows it before the settings are read, so a chat that opens at once has its tools", async () => {
    const first = helper();
    await first.ready();
    first.stop();
    fs.rmSync(path.join(first.dir, "mcp-port"));
    const host = new FakeHost({ useAnother: true });
    host.readable = false;
    const stop = startRoles(host.server, { dataDir: first.dir, log: silentLogger });
    stops.push(stop);
    await until(() => fs.existsSync(path.join(first.dir, "mcp-port")));
    expect(await opens(host)).toEqual(["hopkins"]);
  });

  it("changes at once with the setting, both ways, and what it kept is still there", async () => {
    // It has kept things of its own.
    const dir = tmpDir();
    const env = setup();
    const kept = env.reminders.create({ text: "call the bank", when: "tomorrow 9am" }, agentSource(env.clock.now()), "personal");
    if (!kept.ok) throw new Error(kept.error);
    fs.copyFileSync(path.join(env.dir, "state.json"), path.join(dir, "state.json"));
    const there = helper({}, dir);
    stops.push(there.stop);
    await there.ready();
    const place = there.place();
    await until(() => place.length > 0);
    expect(place[0]).toMatchObject({ helper: false, open: 1 });
    expect((await there.tools()).map((t) => t.name)).toContain("hopkins_recaps");

    there.host.set({ useAnother: true });
    // What the app had open ends, and it asks again: now it is a helper, with one thing left behind.
    await until(() => place.length > 1);
    const now = there.place();
    await until(() => now.length > 0);
    expect(now[0]).toMatchObject({ helper: true, open: 1 });
    // The same bridge, and so a chat that is open, goes on.
    await until(() => fs.existsSync(path.join(dir, "mcp-port")));
    await wait(30);
    expect((await there.tools()).map((t) => t.name)).not.toContain("hopkins_recaps");
    expect(openThingsIn(dir)).toBe(1);

    there.host.set({ useAnother: false });
    await wait(30);
    const back = there.place();
    await until(() => back.length > 0);
    expect(back[0]).toMatchObject({ helper: false, open: 1 });
    expect(fs.existsSync(path.join(dir, HELPER_FILE))).toBe(false);
    const store = new Store(dir, silentLogger);
    store.load();
    expect(store.reminders().map((r) => r.text)).toEqual(["call the bank"]);
  });

  it("a hopkins that keeps things is no helper, and says so to one that asks", async () => {
    const there = helper({});
    stops.push(there.stop);
    await there.ready();
    await expect(there.host.invoke("hopkins.calls.answer", { id: "x", text: "y" })).rejects.toThrow("keeps its own reminders and tasks");
  });
});

describe("what it remembers of another computer", () => {
  it("follows the name Paseo shows, on what was set there too", () => {
    const env = setup();
    const r = env.reminders.create({ text: "call the roofer", when: "tomorrow 9am" }, { ...agentSource(env.clock.now()), computer: HERON }, "personal");
    if (!r.ok) throw new Error(r.error);
    expect(env.store.renameComputer(HERON.id, "the roof one")).toBe(true);
    expect(env.store.renameComputer(HERON.id, "the roof one")).toBe(false);
    env.store.save();
    const again = new Store(env.dir, silentLogger);
    again.load();
    expect(again.get(r.reminder.id)!.source).toMatchObject({ agentId: "agent-1", computer: { id: HERON.id, name: "the roof one" } });
  });

  it("names a computer by its id or its name in the settings", () => {
    expect(testConfig({ chatsFrom: ["heron"] }).chatsFrom).toEqual(["heron"]);
    expect(settingsSchema.parse({}).chatsFrom).toEqual([]);
    expect(settingsSchema.parse({}).useAnother).toBe(false);
  });
});
