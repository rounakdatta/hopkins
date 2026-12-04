// Fast and lean (0.5.3): the guard rails. Each test fails if what keeps hopkins light comes undone:
// a run at work rewriting the whole state every minute, the state file growing with briefs nobody
// reads, views pushed when nothing changed, Today carrying every noticed thing, a bundle that bloats.
// Budgets are set from what was measured on 4 Dec 2026 against a copy of a real store (125 tasks,
// 265 messages, 131 noticed things): see docs/design/voice-and-style.md and the PR. Time ceilings
// are loose (a shared CI runner is slow); sizes and counts are exact.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Delivery, Suggestion, Task, TodayView } from "../shared/model";
import { settingsSchema } from "../shared/settings";
import { runLabel } from "../shared/runs";
import { whenPhrase } from "../shared/time";
import { sameProps } from "../client/same";
import { startHopkins } from "../server/app";
import { silentLogger } from "../server/log";
import { Suggestions } from "../server/noticing";
import { Store } from "../server/store";
import { Tasks } from "../server/tasks";
import { buildToday } from "../server/today";
import { agentSource, FakeClock, setup, tmpDir } from "./helpers";
import { Sim } from "./sim";

const DAY = 86_400_000;
const MIN = 60_000;
const brief = (n: number, size: number) => `Brief ${n}: ${"open the file, check it, do the thing and report. ".repeat(Math.ceil(size / 50))}`.slice(0, size);

function task(i: number, now: number, extra: Partial<Task> = {}): Task {
  return {
    id: `t_${String(i).padStart(4, "0")}`,
    text: `task number ${i}`,
    instructions: brief(i, 4_800),
    scope: "personal",
    state: "done",
    tz: "Asia/Kolkata",
    dueAt: now - 5 * DAY,
    cwd: "/tmp",
    agentId: `agent-${i}`,
    attempts: 1,
    createdAt: now - 5 * DAY,
    updatedAt: now - 5 * DAY,
    finishedAt: now - 5 * DAY,
    source: agentSource(now - 5 * DAY),
    report: "Done: it went fine and the file is where it belongs.",
    ...extra,
  };
}

const sent = (i: number, at: number): Delivery => ({ id: `d_${i}`, reminderIds: [], kind: "note", createdAt: at, sentAt: at, state: "sent", attempts: 1, message: `A message hopkins sent, number ${i}: ${"words ".repeat(55)}` });

describe("the state file stays small", () => {
  it("moves a brief to the archive three days after its task finished, and a sent message's text too; nothing is lost", () => {
    const dir = tmpDir();
    const now = Date.now();
    const seed = new Store(dir, silentLogger);
    seed.load();
    seed.putTask(task(1, now)); // done 5 days ago: its brief moves
    seed.putTask(task(2, now, { finishedAt: now - DAY, updatedAt: now - DAY })); // done yesterday: stays
    seed.putTask(task(3, now, { state: "failed" })); // failed: can run again, keeps it
    seed.putTask(task(4, now, { state: "scheduled", finishedAt: undefined, dueAt: now + DAY })); // to come: keeps it
    seed.putTask(task(5, now, { state: "cancelled" })); // cancelled 5 days ago: moves
    seed.putDelivery(sent(1, now - 4 * DAY));
    seed.putDelivery(sent(2, now - DAY));
    seed.save();

    const store = new Store(dir, silentLogger);
    store.load();
    const brief = (id: string) => store.getTask(id)!.instructions;
    expect(brief("t_0001")).toBe("");
    expect(brief("t_0005")).toBe("");
    expect(brief("t_0002")).toBe(task(2, now).instructions);
    expect(brief("t_0003")).toBe(task(3, now).instructions);
    expect(brief("t_0004")).toBe(task(4, now).instructions);
    expect(store.deliveries().find((d) => d.id === "d_1")!.message).toBeUndefined();
    expect(store.deliveries().find((d) => d.id === "d_2")!.message).toBe(sent(2, 0).message);

    const archived = (prefix: string) =>
      fs
        .readdirSync(path.join(dir, "archive"))
        .filter((f) => f.startsWith(prefix))
        .flatMap((f) => fs.readFileSync(path.join(dir, "archive", f), "utf8").trim().split("\n"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(archived("briefs-").map((b) => [b.id, b.instructions])).toEqual([
      ["t_0001", task(1, now).instructions],
      ["t_0005", task(5, now).instructions],
    ]);
    expect(archived("messages-").map((m) => [m.id, m.message])).toEqual([["d_1", sent(1, 0).message]]);
    // Written at once: the next start moves nothing again.
    new Store(dir, silentLogger).load();
    expect(archived("briefs-")).toHaveLength(2);
  });

  it("keeps the brief where it is when the archive cannot be written", () => {
    const dir = tmpDir();
    const now = Date.now();
    fs.writeFileSync(path.join(dir, "archive"), "not a folder");
    const seed = new Store(dir, silentLogger);
    seed.load();
    seed.putTask(task(1, now));
    seed.save();
    const store = new Store(dir, silentLogger);
    store.load();
    expect(store.getTask("t_0001")!.instructions).toBe(task(1, now).instructions);
  });

  it("keeps the last good file as the backup, without copying it", () => {
    const dir = tmpDir();
    const store = new Store(dir, silentLogger);
    store.load();
    store.putTask(task(1, Date.now(), { state: "scheduled" }));
    store.save();
    const first = fs.readFileSync(path.join(dir, "state.json"), "utf8");
    store.putTask(task(2, Date.now(), { state: "scheduled" }));
    store.save();
    expect(fs.readFileSync(path.join(dir, "state.json.bak"), "utf8")).toBe(first);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).tasks).toHaveLength(2);
    expect(fs.statSync(path.join(dir, "state.json.bak")).mode & 0o777).toBe(0o600);
  });

  it("shows a lazy change at once and writes it with the next save; only a real save moves the revision", () => {
    const dir = tmpDir();
    const store = new Store(dir, silentLogger);
    store.load();
    store.save();
    const seen = vi.fn();
    store.onChange(seen);
    const rev = store.revision();
    store.putTask(task(1, Date.now(), { state: "running" }));
    store.saveSoon();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(store.revision()).toBe(rev);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).tasks).toHaveLength(0);
    store.flush();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).tasks).toHaveLength(1);
    store.save();
    expect(store.revision()).toBe(rev + 1);
  });

  it("budget: a store shaped like a real one loads, saves and builds Today well within its time, and the file halves", () => {
    const env = setup(new Date().toISOString());
    const now = env.clock.now();
    for (let i = 0; i < 100; i++) env.store.putTask(task(i, now));
    for (let i = 100; i < 125; i++) env.store.putTask(task(i, now, { state: "scheduled", dueAt: now + (i - 99) * 3_600_000, finishedAt: undefined, instructions: brief(i, 3_400) }));
    for (let i = 0; i < 265; i++) env.store.putDelivery(sent(i, now - 4 * DAY));
    for (let i = 0; i < 131; i++) {
      const s: Suggestion = { id: `s_${i}`, key: `key-${i}`, text: `renew the thing number ${i}`, why: `from your notes: renew thing ${i} before it lapses`, when: null, scope: "personal", origin: "history", state: "open", createdAt: now - DAY, sourceTitle: null } as Suggestion;
      env.store.putSuggestion(s);
    }
    env.store.save();
    const before = fs.statSync(path.join(env.dir, "state.json")).size;
    const t0 = performance.now();
    const store = new Store(env.dir, silentLogger);
    store.load();
    const loadMs = performance.now() - t0;
    const after = fs.statSync(path.join(env.dir, "state.json")).size;
    expect(after).toBeLessThan(before / 2);

    const t1 = performance.now();
    store.save();
    const saveMs = performance.now() - t1;
    const tasks = new Tasks(store, env.reminders, env.clock, env.config);
    const suggestions = new Suggestions(store, env.reminders, env.clock, env.config);
    const build = () => buildToday(store, env.reminders, env.config(), now, { running: true, lastTickAt: now, connected: true, problems: [] }, { suggestions, available: true, backfill: store.backfill() }, tasks);
    build(); // warm: the first build in a fresh process compiles its code
    const t2 = performance.now();
    const view = build();
    const todayMs = performance.now() - t2;
    // Today carries the deck's first cards and the count, never the whole queue.
    expect(view.noticed).toHaveLength(3);
    expect(view.noticedCount).toBe(131);
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(24_000);
    // Measured on a busy 1.5-core host: load 20 ms, save 20 ms, Today 5 ms. Far past that is a regression.
    expect(loadMs).toBeLessThan(400);
    expect(saveMs).toBeLessThan(200);
    expect(todayMs).toBeLessThan(150);
  });
});

describe("a run at work does not rewrite the state every minute", () => {
  it("writes a newer sign of life lazily; what changes how it stands is saved at once", async () => {
    const TEXT = "long build";
    const sim = new Sim({ scripts: { [TEXT]: [[{ work: 3 * 3_600_000, every: MIN }, { report: "done", text: "Built." }]] } });
    sim.create(TEXT, { when: "in 1m" });
    await sim.run(5 * MIN);
    const save = vi.spyOn(sim.env.store, "save");
    const lazy = vi.spyOn(sim.env.store, "saveSoon");
    await sim.run(2 * 3_600_000);
    // About 120 looks in two hours, each with a newer sign of life: shown at once, written lazily.
    expect(lazy.mock.calls.length).toBeGreaterThan(60);
    expect(save.mock.calls.length).toBeLessThan(10);
    sim.env.store.flush();
    const onDisk = JSON.parse(fs.readFileSync(path.join(sim.env.dir, "state.json"), "utf8")) as { tasks: Task[] };
    const live = onDisk.tasks.find((t) => t.text === TEXT)!.live!;
    expect(sim.env.clock.now() - live.lastActivityAt!).toBeLessThan(2 * MIN);
    await sim.run(2 * 3_600_000);
    expect(sim.task(sim.env.store.tasks().find((t) => t.text === TEXT)!.id).state).toBe("done");
  });
});

// --- the whole plugin, as Paseo runs it ----------------------------------------------------------

function fakeHost() {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: settingsSchema.parse({ timezone: "Asia/Kolkata", noticing: false }) }),
      subscribe: () => () => undefined,
    }),
    addHook: () => () => undefined,
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => void handlers.set(contract.name, handler),
    on: () => () => undefined,
    before: () => () => undefined,
    registerProvider: () => undefined,
    registerUsageSource: () => undefined,
  } as unknown as PluginServerContext;
  return { server, handlers };
}

describe("open views hear from hopkins only when something changed", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    // This shell may be inside a real Paseo: never let the test reach that daemon.
    for (const key of ["PASEO_LISTEN", "PASEO_PASSWORD", "PASEO_HOME"]) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
  });

  it("pushes Today once while nothing changes, and again for a change", async () => {
    const dir = tmpDir();
    const clock = new FakeClock(Date.now());
    const host = fakeHost();
    const stop = startHopkins(host.server, { dataDir: dir, clock, log: silentLogger, tickMs: 3_600_000, refreshMs: 30 });
    // Once started (settings read, the scheduler running): from then on nothing changes by itself.
    await new Promise((r) => setTimeout(r, 300));
    const views: TodayView[] = [];
    const subscription = new AbortController();
    const paseo = { agents: { list: () => Promise.reject(new Error("not here")) } };
    void host.handlers.get("hopkins.today.watch")!({}, { paseo, signal: subscription.signal, push: async (v: TodayView) => void views.push(v) });
    try {
      // Thirty refreshes later: the same view, so the one sent on subscribing is all.
      await new Promise((r) => setTimeout(r, 900));
      expect(views).toHaveLength(1);
      // A real change goes out (once).
      await host.handlers.get("hopkins.recaps")!({ morning: "08:30" }, { paseo });
      await new Promise((r) => setTimeout(r, 300));
      expect(views).toHaveLength(2);
      expect(views[1]!.recaps.morning).toBe("08:30");
    } finally {
      subscription.abort();
      stop();
    }
  });
});

// --- small rules the views share ---------------------------------------------------------------

describe("the shared words and the memo rule", () => {
  it("says a time one way inside a sentence", () => {
    const tz = "Asia/Kolkata";
    const now = Date.parse("2026-12-04T06:30:00Z"); // Fri 12pm IST
    expect(whenPhrase(Date.parse("2026-12-04T10:30:00Z"), tz, now)).toBe("at 4pm");
    expect(whenPhrase(Date.parse("2026-12-05T03:30:00Z"), tz, now)).toBe("tomorrow at 9am");
    expect(whenPhrase(Date.parse("2026-12-03T17:30:00Z"), tz, now)).toBe("yesterday at 11pm");
    expect(whenPhrase(Date.parse("2026-12-08T03:30:00Z"), tz, now)).toBe("on Tue 8 Dec at 9am");
  });

  it("labels a run as Today labels a card: its time, or since when it works", () => {
    expect(runLabel({ state: "done", day: "Today", time: "12:24pm" })).toBe("12:24pm");
    expect(runLabel({ state: "done", day: "Yesterday", time: "10:57pm" })).toBe("Yesterday 10:57pm");
    expect(runLabel({ state: "running", day: "Today", time: "11:13am" })).toBe("Since 11:13am");
    expect(runLabel({ state: "running", day: "Yesterday", time: "10:57pm" })).toBe("Since yesterday 10:57pm");
  });

  it("draws a card again only when its data changed", () => {
    const act = () => undefined;
    const item = { id: "r1", text: "call the bank", when: "11am" };
    expect(sameProps({ item, busy: false, act }, { item: { ...item }, busy: false, act })).toBe(true);
    expect(sameProps({ item, busy: false, act }, { item: { ...item, text: "call the bank today" }, busy: false, act })).toBe(false);
    expect(sameProps({ item, busy: false, act }, { item, busy: true, act })).toBe(false);
    expect(sameProps({ item, busy: false, act }, { item, busy: false, act: () => undefined })).toBe(false);
  });
});

describe("the app's bundle stays lean", () => {
  it("budget: compiled as Paseo compiles it, the client bundle stays under 250 KB", async () => {
    const require = createRequire(import.meta.url);
    const { build } = require("esbuild") as typeof import("esbuild");
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const out = await build({
      entryPoints: [path.join(root, "index.client.tsx")],
      bundle: true,
      format: "cjs",
      jsx: "automatic",
      platform: "neutral",
      target: "es2020",
      mainFields: ["module", "main"],
      supported: { "async-await": false },
      external: ["@getpaseo/*", "@tanstack/react-query", "react", "react/jsx-runtime", "react-native", "zod"],
      minifyWhitespace: true,
      minifySyntax: true,
      write: false,
      logLevel: "silent",
    });
    // Whitespace-minified with names kept, as Paseo ships it: 206 KB in 0.5.1, 224 KB in 0.5.2 (recurring
    // tasks), 232 KB in 0.5.3. A new dependency or a copy of the server's code in the app shows here first.
    expect(out.outputFiles[0]!.contents.byteLength).toBeLessThan(250_000);
  });
});
