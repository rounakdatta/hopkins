// The other computers connected to this Paseo: which there are, the way to each (opened when there is
// work on it, reopened when it drops, closed when nothing needs it), what is asked of them, and what
// is kept about their work so that an older hopkins neither runs nor loses it.

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { Computers, runEventOf, type ComputersOptions } from "../server/computers";
import { silentLogger, type Logger } from "../server/log";
import type { DaemonLike, HostDirectory, Subscription, There } from "../server/paseo-link";
import { Store } from "../server/store";
import { folderOn, lastTurnOf, PaseoTaskPort } from "../server/task-port";
import { createTools } from "../server/tools";
import { Tasks } from "../server/tasks";
import { SeriesBook } from "../server/series";
import type { Task } from "../shared/model";
import { onComputer, plainName, whoWasOffline } from "../shared/computers";
import { idFactory, setup, testConfig, tmpDir } from "./helpers";

type Host = HostDirectory["hosts"][number];
const host = (serverId: string, label: string | null, status = "online", more: Partial<Host> = {}): Host => ({ serverId, label, status, enabled: true, ...more });

/** Paseo as hopkins sees it: a directory of computers that changes, and a client for each that connects and drops. */
class FakePaseo {
  directory: HostDirectory = { self: { serverId: "srv_home", label: "pod-1234" }, hosts: [] };
  private readonly watchers = new Set<{ snapshot(d: HostDirectory): void; update(m: unknown): void; error?(e: unknown): void }>();
  readonly clients = new Map<string, FakeThere>();
  opened: string[] = [];
  asked = 0;
  origin: DaemonLike = {
    observeHosts: () => {
      this.asked += 1;
      let mine: { snapshot(d: HostDirectory): void; update(m: unknown): void } | null = null;
      return {
        ready: Promise.resolve(),
        subscribe: (o) => {
          mine = o;
          this.watchers.add(o);
          queueMicrotask(() => o.snapshot(this.directory));
          return () => void this.watchers.delete(o);
        },
        release: async () => void (mine && this.watchers.delete(mine)),
      } as Subscription<HostDirectory>;
    },
  } as DaemonLike;

  set(...hosts: Host[]): void {
    this.directory = { ...this.directory, hosts };
    for (const w of [...this.watchers]) w.update({ type: "hosts.changed", payload: { subscriptionId: "s", directory: this.directory } });
  }
  fails(): void {
    for (const w of [...this.watchers]) w.error?.(new Error("boom"));
    this.watchers.clear();
  }
  open = (_origin: DaemonLike, id: string): There => {
    this.opened.push(id);
    const there = new FakeThere();
    this.clients.set(id, there);
    return there as unknown as There;
  };
}

class FakeThere {
  api = {};
  folders = new Set(["/home/ann", "/home/ann/work"]);
  inHome: string[] = ["/home/ann/Documents"];
  private listener: ((s: { status: string }) => void) | null = null;
  closed = false;
  hurried = 0;
  connects = true;
  followed: string[][] = [];
  released = 0;
  events: { update(m: unknown): void; error?(e: unknown): void } | null = null;
  says(status: string): void {
    this.listener?.({ status });
  }
  daemon = {
    subscribeConnectionStatus: (l: (s: { status: string }) => void) => {
      this.listener = l;
      l({ status: "idle" });
      return () => (this.listener = null);
    },
    connect: async () => {
      if (this.connects) this.says("connected");
    },
    ensureConnected: () => void (this.hurried += 1),
    close: async () => void (this.closed = true),
    listDirectory: async (cwd: string, at: string) => {
      expect(at).toBe(".");
      if (!this.folders.has(cwd)) throw new Error(`ENOENT: no such file or directory, stat '${cwd}'`);
      return { path: ".", entries: [] };
    },
    getDirectorySuggestions: async () => ({ directories: this.inHome }),
    observeTimeline: (ids: string[]) => {
      this.followed.push(ids);
      return {
        ready: Promise.resolve(),
        subscribe: (o: { update(m: unknown): void; error?(e: unknown): void }) => {
          this.events = o;
          return () => undefined;
        },
        release: async () => void (this.released += 1),
      };
    },
  };
}

function world(over: Partial<ComputersOptions> = {}) {
  const paseo = new FakePaseo();
  const seen: string[] = [];
  let now = 1_000;
  let connected = true;
  const computers = new Computers({
    origin: () => (connected ? paseo.origin : null),
    open: paseo.open,
    now: () => now,
    log: silentLogger,
    onReady: (id) => void seen.push(`ready ${id}`),
    onChange: () => undefined,
    onRunEvent: (id, agentId, event, provider) => void seen.push(`${id} ${agentId} ${event} ${provider}`),
    onRename: (id, name) => void seen.push(`${id} is called ${name}`),
    ...over,
  });
  return { paseo, computers, seen, advance: (ms: number) => (now += ms), connect: (c: boolean) => (connected = c) };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

describe("which computers there are", () => {
  it("are the ones Paseo knows besides its own, by the name Paseo shows, never the switched-off ones", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_home", "pod-1234"), host("srv_p", "heron"), host("srv_h", "Egret", "offline"), host("srv_x", "old", "disabled"), host("srv_y", "off", "offline", { enabled: false }), { serverId: null, label: "typed wrong", status: "error" }];
    expect(computers.available).toBe(false);
    computers.start();
    await settle();
    expect(computers.available).toBe(true);
    expect(computers.list()).toEqual([
      { id: "srv_h", name: "Egret", online: false },
      { id: "srv_p", name: "heron", online: true },
    ]);
  });

  it("are found by name in any case or by id; hopkins's own needs no naming", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_p", "heron"), host("srv_1", "MacBook"), host("srv_2", "macbook")];
    computers.start();
    await settle();
    const found = (name: string) => {
      const r = computers.find(name);
      return r.ok ? r.computer : r.error;
    };
    expect(found(" Heron ")).toEqual({ id: "srv_p", name: "heron" });
    expect(found("srv_p")).toEqual({ id: "srv_p", name: "heron" });
    for (const own of ["", "here", "this computer", "srv_home", "pod-1234"]) expect(found(own)).toBeNull();
    // Two with one name: never a guess.
    expect(found("macbook")).toBe("2 computers are called macbook: pass the id of the one you mean (srv_2, srv_1)");
    expect(found("srv_2")).toEqual({ id: "srv_2", name: "macbook" });
    expect(found("heorn")).toBe("no computer called heorn is connected to this Paseo. There are: heron, macbook, MacBook");
  });

  it("are none on a Paseo that cannot have any, which says so once", async () => {
    const lines: string[] = [];
    const log = { ...silentLogger, info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) } as Logger;
    const { computers, paseo } = world({ log });
    paseo.origin = {} as DaemonLike;
    computers.start();
    expect(computers.list()).toEqual([]);
    expect(computers.find("heron")).toMatchObject({ ok: false, error: expect.stringContaining("leave computer out") });
    const refusing = world({ log });
    refusing.paseo.origin = { observeHosts: () => { throw new Error("hosts are not supported by this daemon"); } } as unknown as DaemonLike;
    refusing.computers.start();
    for (let i = 0; i < 5; i++) refusing.computers.want(["srv_p"]);
    expect(lines).toHaveLength(1);
  });

  it("keep a name that is one short line of plain words, whatever they call themselves", () => {
    expect(plainName("  my\nMac <b>Pro</b> ", "srv_1")).toBe("my Mac b Pro /b");
    expect(plainName("x".repeat(80), "srv_1")).toHaveLength(40);
    expect(plainName("\u0007", "srv_1")).toBe("srv_1");
    expect(plainName(null, "srv_1")).toBe("srv_1");
  });

  it("tell when one gets another name", async () => {
    const { paseo, computers, seen } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    await settle();
    paseo.set(host("srv_p", "heron (new)"));
    expect(seen).toEqual(["srv_p is called heron", "srv_p is called heron (new)"]);
  });
});

describe("the way to a computer", () => {
  it("opens when there is work on it, and only then", async () => {
    const { paseo, computers, seen } = world();
    paseo.directory.hosts = [host("srv_p", "heron"), host("srv_h", "egret")];
    computers.start();
    await settle();
    expect(paseo.opened).toEqual([]);
    computers.want(["srv_p"]);
    await settle();
    expect(paseo.opened).toEqual(["srv_p"]);
    expect(computers.port("srv_p")).toBeInstanceOf(PaseoTaskPort);
    expect(computers.port("srv_h")).toBeNull();
    expect(computers.absence("srv_p")).toBeNull();
    expect(seen.at(-1)).toBe("ready srv_p");
    // Nothing to do there any more: closed.
    computers.want([]);
    expect(paseo.clients.get("srv_p")!.closed).toBe(true);
    expect(computers.port("srv_p")).toBeNull();
  });

  it("is not tried while Paseo itself says the computer is offline, and is hurried once it is online", async () => {
    const { paseo, computers, advance, seen } = world();
    paseo.directory.hosts = [host("srv_p", "heron", "offline")];
    computers.start();
    await settle();
    computers.want(["srv_p"]);
    expect(paseo.opened).toEqual([]);
    expect(computers.absence("srv_p")).toEqual({ since: 1_000, gone: false });
    advance(5_000);
    paseo.set(host("srv_p", "heron"));
    await settle();
    expect(paseo.opened).toEqual(["srv_p"]);
    const client = paseo.clients.get("srv_p")!;
    // It drops: the port is gone at once, with the time it went.
    advance(5_000);
    client.says("disconnected");
    expect(computers.port("srv_p")).toBeNull();
    expect(computers.absence("srv_p")).toEqual({ since: 11_000, gone: false });
    computers.want(["srv_p"]);
    // The same client comes back, hurried, instead of a second one beside it.
    expect(client.hurried).toBeGreaterThan(0);
    expect(paseo.opened).toEqual(["srv_p"]);
    client.says("connected");
    expect(computers.absence("srv_p")).toBeNull();
    expect(seen.filter((s) => s === "ready srv_p")).toHaveLength(2);
  });

  it("to one that is no longer connected to this Paseo is closed for good, and said to be gone", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    computers.want(["srv_p"]);
    await settle();
    paseo.set();
    paseo.clients.get("srv_p")!.says("disconnected");
    expect(computers.absence("srv_p")).toMatchObject({ gone: true });
    expect(computers.state("srv_p")).toBe("gone");
  });

  it("is found again after Paseo stopped telling, or hopkins connected anew", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    await settle();
    paseo.fails();
    computers.want(["srv_p"]);
    await settle();
    expect(paseo.asked).toBe(2);
    expect(computers.port("srv_p")).not.toBeNull();
    // The same connection is not watched twice.
    computers.start();
    expect(paseo.asked).toBe(2);
  });

  it("after hopkins stops, is closed and stays closed", async () => {
    const { paseo, computers, seen } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    computers.want(["srv_p"]);
    await settle();
    computers.stop();
    expect(paseo.clients.get("srv_p")!.closed).toBe(true);
    const before = seen.length;
    paseo.clients.get("srv_p")!.says("connected");
    computers.want(["srv_p"]);
    paseo.set(host("srv_p", "renamed"));
    await settle();
    expect(seen).toHaveLength(before);
    expect(paseo.opened).toEqual(["srv_p"]);
  });
});

describe("what happens in the runs there", () => {
  const event = (agentId: string, type: string) => ({ type: "agent_stream", payload: { agentId, event: { type, provider: "claude" } } });

  it("comes as it happens, for the runs asked about, and nothing else of the conversation does", async () => {
    const { paseo, computers, seen } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    computers.want(["srv_p"]);
    await settle();
    seen.length = 0;
    computers.follow(new Map([["srv_p", ["a2", "a1", "a2"]]]));
    const client = paseo.clients.get("srv_p")!;
    expect(client.followed).toEqual([["a1", "a2"]]);
    // Asked again with the same runs: nothing is subscribed anew.
    computers.follow(new Map([["srv_p", ["a1", "a2"]]]));
    expect(client.followed).toHaveLength(1);
    for (const type of ["turn_started", "timeline", "usage_updated", "permission_resolved", "turn_completed", "turn_failed", "turn_canceled"]) client.events!.update(event("a1", type));
    expect(seen).toEqual(["turn-started", "permission-settled", "turn-completed", "turn-failed", "turn-stopped"].map((e) => `srv_p a1 ${e} claude`));
    computers.follow(new Map());
    expect(client.released).toBe(1);
  });

  it("is asked for again when following breaks", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_p", "heron")];
    computers.start();
    computers.want(["srv_p"]);
    await settle();
    const runs = new Map([["srv_p", ["a1"]]]);
    computers.follow(runs);
    const client = paseo.clients.get("srv_p")!;
    client.events!.error!(new Error("lost"));
    computers.follow(runs);
    expect(client.followed).toHaveLength(2);
  });

  it("reads only what names a run and an event it knows", () => {
    expect(runEventOf(event("a1", "turn_started"))).toEqual({ agentId: "a1", event: "turn-started", provider: "claude" });
    for (const other of [null, {}, { type: "agent_update" }, event("a1", "timeline"), { type: "agent_stream", payload: { event: { type: "turn_started" } } }]) expect(runEventOf(other)).toBeNull();
  });
});

describe("a folder on another computer", () => {
  const there = () => new FakeThere().daemon;

  it("is a whole path there: its own home, not this computer's", async () => {
    expect(await folderOn(there(), "~/work", "heron")).toBe("/home/ann/work");
    expect(await folderOn(there(), "~", "heron")).toBe("/home/ann");
    expect(await folderOn(there(), "/home/ann/work/", "heron")).toBe("/home/ann/work");
    expect(await folderOn(there(), `/home/ann/work${"/".repeat(100)}`, "heron")).toBe("/home/ann/work");
    // Slashes that end in something else take no longer than any other path.
    const began = performance.now();
    await expect(folderOn(there(), `/home/ann${"/".repeat(100_000)}garden`, "heron")).rejects.toThrow("does not exist on heron");
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("that is not there, or not a whole path, is refused in words", async () => {
    await expect(folderOn(there(), "~/garden", "heron")).rejects.toThrow("the folder /home/ann/garden does not exist on heron");
    await expect(folderOn(there(), "work", "heron")).rejects.toThrow("pass the folder on heron as a whole path, or one that begins with ~/");
    const empty = new FakeThere();
    empty.inHome = [];
    await expect(folderOn(empty.daemon, "~/work", "heron")).rejects.toThrow("could not tell where the home folder is on heron");
  });

  it("asked of a computer that is offline is kept as asked, to be found when the run starts", async () => {
    const { paseo, computers } = world();
    paseo.directory.hosts = [host("srv_p", "heron", "offline")];
    computers.start();
    await settle();
    expect(await computers.folder({ id: "srv_p", name: "heron" }, "~/work")).toEqual({ folder: "~/work", seen: false });
    paseo.set(host("srv_p", "heron"));
    expect(await computers.folder({ id: "srv_p", name: "heron" }, "~/work")).toEqual({ folder: "/home/ann/work", seen: true });
    // A question alone leaves no way open behind it.
    computers.want([]);
    expect(paseo.clients.get("srv_p")!.closed).toBe(true);
  });

  it("kept as asked, is found before the run's agent is made there", async () => {
    const there = new FakeThere();
    const made: unknown[] = [];
    const api = {
      workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), create: async (r: { source: { path: string } }) => ({ id: "w1", agents: { create: async (a: object) => (made.push({ ...a, path: r.source.path }), { id: "a1", run: async () => ({ status: "idle", lastMessage: "ok" }) }) } }) },
      agents: {},
    };
    const port = new PaseoTaskPort({ api, daemon: there.daemon } as never);
    const task = { id: "t_1", text: "back up", cwd: "~/work", computer: { id: "srv_p", name: "heron" }, attempts: 1 } as Task;
    await port.run(task, "go", testConfig(), () => undefined, 1_000);
    expect(made).toMatchObject([{ path: "/home/ann/work", title: "back up" }]);
    await expect(port.run({ ...task, cwd: "~/nowhere" }, "go", testConfig(), () => undefined, 1_000)).rejects.toThrow("the folder /home/ann/nowhere does not exist on heron");
  });
});

describe("how a run elsewhere ended, from Paseo's record of it", () => {
  const e = (type: string, more: object = {}, timestamp = "2026-12-30T10:00:00Z") => ({ item: { type, ...more }, timestamp });

  it("is its last words when it ended with some, whole, however many pieces they came in", () => {
    const entries = [e("user_message", { text: "go" }), e("tool_call", { status: "completed" }), e("assistant_message", { text: "All ", messageId: "m1" }), e("assistant_message", { text: "healthy.", messageId: "m1" }), e("assistant_message", { text: "Bye.", messageId: "m2" }), e("todo")];
    expect(lastTurnOf(entries)).toEqual({ ended: "reply", text: "All healthy.\nBye.", at: Date.parse("2026-12-30T10:00:00Z") });
  });

  it("is no end at all when something else came last", () => {
    expect(lastTurnOf([e("assistant_message", { text: "Let me look." }), e("tool_call", { status: "running" })])).toMatchObject({ ended: "mid-turn" });
    expect(lastTurnOf([e("user_message", { text: "go" })])).toMatchObject({ ended: "mid-turn" });
    expect(lastTurnOf([e("tool_call", { status: "canceled" })])).toMatchObject({ ended: "interrupted" });
    expect(lastTurnOf([e("error", { message: "usage limit reached" })])).toMatchObject({ ended: "error", text: "usage limit reached" });
    expect(lastTurnOf([])).toMatchObject({ ended: "unknown" });
  });
});

// --- what is kept ----------------------------------------------------------------------------------

const HERON = { id: "srv_p", name: "heron" };
const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
function kept() {
  const env = setup("2026-11-17T10:00:00Z", { personalFolder: tmpDir() });
  const tasks = new Tasks(env.store, env.reminders, env.clock, env.config);
  const book = new SeriesBook(env.store, tasks, env.reminders, env.clock, env.config, silentLogger, idFactory(), () => undefined);
  const source = { via: "agent" as const, agentId: "a", at: env.clock.now() };
  const place = { place: { computer: HERON, cwd: "/home/ann/work" } };
  const there = tasks.create({ text: "back up", instructions: "Back up the folder, and check it.", when: "tomorrow 9am", ...place }, source, "personal");
  const here = tasks.create({ text: "water", instructions: "Water the plants, every one of them.", when: "tomorrow 9am" }, source, "personal");
  const series = book.create({ text: "sign-ins", instructions: "Refresh only what expired, nothing else.", repeat: "daily", at: ["09:30"], ...place }, source, "personal");
  if (!there.ok || !here.ok || !series.ok) throw new Error("could not set them");
  return { ...env, tasks, book, there: there.task, here: here.task, series: series.series };
}

describe("what is kept about other computers' work", () => {
  it("lies under a key of its own, where a hopkins that knows no computers never runs it", () => {
    const { dir, there, here, series, store, book, clock } = kept();
    book.tick(clock.now());
    store.save();
    const state = read(dir);
    expect(state.elsewhere.tasks.map((t: Task) => t.id)).toEqual([there.id]);
    expect(state.elsewhere.series.map((s: { id: string }) => s.id)).toEqual([series.id]);
    // What such a hopkins would start here: this computer's own task, and for the series only a word that it waits.
    expect(state.series).toEqual([]);
    const mine = state.tasks.filter((t: Task) => t.id !== here.id) as Task[];
    expect(mine).toHaveLength(1);
    expect(mine[0]!.computer).toBeUndefined();
    expect(mine[0]!.instructions).toContain("The job must NOT be done on this one");
    expect(mine[0]!.instructions).toContain("on heron");
    expect(mine[0]!.instructions).not.toContain("Refresh only what expired");
    // And this one reads it all back as it was.
    const again = new Store(dir, silentLogger);
    again.load();
    expect(again.getTask(there.id)).toEqual(store.getTask(there.id));
    expect(again.getSeries(series.id)).toEqual(store.getSeries(series.id));
  });

  it("that cannot be read is set aside whole: it never runs, here or there, and is never lost", () => {
    const { dir, store, there, here } = kept();
    store.save();
    const state = read(dir);
    delete state.elsewhere.tasks[0].computer.id; // damaged: whose is it?
    state.elsewhere.tasks.push({ from: "a later release" });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    const next = new Store(dir, silentLogger);
    next.load();
    expect(next.getTask(there.id)).toBeUndefined();
    expect(next.getTask(here.id)).toBeDefined();
    next.save();
    const after = read(dir);
    expect(after.tasks.map((t: Task) => t.id)).not.toContain(there.id);
    expect(after.elsewhere.tasks.map((t: Task) => t.id ?? null)).toEqual([there.id, null]);
  });

  it("follows the name Paseo shows", () => {
    const { store, there, series } = kept();
    expect(store.renameComputer("srv_p", "heron")).toBe(false);
    expect(store.renameComputer("srv_p", "the work one")).toBe(true);
    expect(onComputer(store.getTask(there.id)!)).toBe(" on the work one");
    expect(store.getSeries(series.id)!.computer).toEqual({ id: "srv_p", name: "the work one" });
  });

  it("knows whose absence kept something from running", () => {
    expect(whoWasOffline({ computer: HERON, away: { since: 1, until: 2 } })).toBe("heron");
    expect(whoWasOffline({ computer: HERON })).toBe("hopkins");
    expect(whoWasOffline({})).toBe("hopkins");
  });
});

// --- setting one -----------------------------------------------------------------------------------

function tools(over: { computers?: ReturnType<typeof world>["computers"] } = {}) {
  const env = setup("2026-11-17T10:00:00Z", { personalFolder: tmpDir() });
  const tasks = new Tasks(env.store, env.reminders, env.clock, env.config);
  const series = new SeriesBook(env.store, tasks, env.reminders, env.clock, env.config, silentLogger, idFactory(), () => undefined);
  const all = createTools({ reminders: env.reminders, tasks, series, config: env.config, clock: env.clock, isThread: () => false, changed: () => {}, ...over });
  const task = all.find((t) => t.name === "hopkins_task") as AgentToolDefinition;
  const call = (input: object) =>
    task.execute(task.input.parse(input), { agent: { id: "a", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/home/someone", title: "x", background: false, metadata: {} }, paseo: {} as never, signal: new AbortController().signal });
  return { ...env, tasks, series, call };
}

describe("asking for something on another computer", () => {
  const ask = { action: "create", text: "back up", instructions: "Back up the folder, and check that it worked.", when: "tomorrow 9am" };
  const online = async () => {
    const w = world();
    w.paseo.directory.hosts = [host("srv_p", "heron")];
    w.computers.start();
    await settle();
    return w;
  };

  it("sets it there, in a folder found there, and says so", async () => {
    const { computers } = await online();
    const t = tools({ computers });
    const r = await t.call({ ...ask, computer: "Heron", cwd: "~/work" });
    expect(r.text).toMatch(/^Task set for tomorrow 9am: back up\. hopkins will start an agent on heron to do it then, and tell you in the hopkins conversation how it went\.\n\(id /);
    expect(t.tasks.list()[0]).toMatchObject({ computer: { id: "srv_p", name: "heron" }, cwd: "/home/ann/work" });
    const again = await t.call({ ...ask, text: "sign-ins", computer: "heron", cwd: "~/work", repeat: "daily" });
    expect(again.text).toContain("hopkins starts an agent on heron each time");
    expect(t.series.list()[0]).toMatchObject({ computer: { id: "srv_p" }, cwd: "/home/ann/work" });
    const list = await t.call({ action: "list" });
    expect(list.text).toContain('"back up" on heron');
    expect(list.text).toContain('"sign-ins" on heron · repeats');
    expect(list.text).toContain("Computers a task can run on: this one; heron.");
  });

  it("without a folder, works in that computer's home when this one's folder means nothing there", async () => {
    const { computers } = await online();
    const t = tools({ computers });
    await t.call({ ...ask, computer: "heron" });
    expect(t.tasks.list()[0]!.cwd).toBe("/home/ann");
  });

  it("while it is offline, is set all the same, and says what could not be looked at yet", async () => {
    const w = world();
    w.paseo.directory.hosts = [host("srv_p", "heron", "offline")];
    w.computers.start();
    await settle();
    const t = tools({ computers: w.computers });
    const r = await t.call({ ...ask, computer: "heron", cwd: "~/work" });
    expect(r.text).toContain("heron is offline now: hopkins looks for the folder ~/work there when the run starts.");
    expect(t.tasks.list()[0]).toMatchObject({ computer: { id: "srv_p" }, cwd: "~/work" });
    expect((await t.call({ action: "list" })).text).toContain("heron (offline now)");
  });

  it("refuses, in words that say what to do, a computer or a folder that is not there", async () => {
    const { computers } = await online();
    const t = tools({ computers });
    for (const [more, words] of [
      [{ computer: "heorn" }, "Not saved: no computer called heorn is connected to this Paseo. There is: heron."],
      [{ computer: "heron", cwd: "~/garden" }, "Not saved: the folder /home/ann/garden does not exist on heron."],
      [{ computer: "heron", cwd: "~/work", needs: ["gpg"] }, "Not saved: hopkins can check needs only on its own computer, not on heron: leave it out, and put what the run itself should check in its brief"],
    ] as const) {
      const r = await t.call({ ...ask, ...more });
      expect(r.isError).toBe(true);
      expect(r.text!.startsWith(words)).toBe(true);
    }
    expect(t.tasks.list()).toEqual([]);
  });

  it("named for hopkins's own, or not named at all, is a task here as ever", async () => {
    const { computers } = await online();
    const t = tools({ computers });
    await t.call({ ...ask, computer: "here" });
    await t.call({ ...ask, text: "water the plants" });
    expect(t.tasks.list().map((x) => x.computer)).toEqual([undefined, undefined]);
    // With no other computer connected there is nothing to choose, so nothing is said about it.
    const alone = tools();
    await alone.call(ask);
    expect((await alone.call({ action: "list" })).text).not.toContain("Computers");
  });
});
