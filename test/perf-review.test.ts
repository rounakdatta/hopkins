// What an independent review of 0.5.3 found, each kept as a test of the fix (4 Dec 2026): the noticed
// list's copy in the app, the archive's durability, a lazy write that fails, the backup by link, the
// backstop briefs the recurring tasks read, and the run label's casing.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../shared/model";
import { runLabel } from "../shared/runs";
import { silentLogger } from "../server/log";
import { BACKSTOP_MARK, Store } from "../server/store";
import { tmpDir } from "./helpers";

// A tiny hook runtime, enough to drive useNoticedList (client/live.ts) render by render.
const rt = vi.hoisted(() => {
  type Slot = { deps?: unknown[]; value?: unknown; cleanup?: unknown; unsub?: () => void };
  const state = { slots: [] as Slot[], i: 0, dirty: false, effects: [] as (() => void)[] };
  const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  const react = {
    useRef: (v: unknown) => {
      const k = state.i++;
      state.slots[k] ??= { value: { current: v } };
      return state.slots[k]!.value;
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const k = state.i++;
      const s = state.slots[k];
      if (s && same(s.deps, deps)) return s.value;
      state.slots[k] = { deps, value: fn };
      return fn;
    },
    useSyncExternalStore: (subscribe: (cb: () => void) => () => void, get: () => unknown) => {
      const k = state.i++;
      state.slots[k] ??= { unsub: subscribe(() => void (state.dirty = true)) };
      return get();
    },
    useEffect: (fn: () => unknown, deps: unknown[]) => {
      const k = state.i++;
      const s = state.slots[k];
      if (s && same(s.deps, deps)) return;
      state.effects.push(() => {
        if (typeof s?.cleanup === "function") (s.cleanup as () => void)();
        state.slots[k] = { deps, cleanup: fn() };
      });
    },
  };
  return { state, react };
});
vi.mock("react", () => rt.react);
const server = vi.hoisted(() => ({ items: [] as { id: string }[], fail: 0, calls: 0 }));
// useRpc hands back the same function on every render, as the SDK's does.
const ask = vi.hoisted(() => async () => {
  server.calls++;
  if (server.fail > 0) {
    server.fail--;
    throw new Error("down");
  }
  return { items: server.items.map((x) => ({ ...x })) };
});
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => ask, useSubscription: () => ({ status: "live" }) }));
const { useNoticedList } = await import("../client/live");

const flush = () => new Promise((r) => setTimeout(r, 0));
/** One render plus its effects, and every re-render the external store asks for, until it settles. */
async function render(host: string, count: number, key: string) {
  let out!: ReturnType<typeof useNoticedList>;
  const frames: ReturnType<typeof useNoticedList>[] = [];
  for (let n = 0; n < 30; n++) {
    rt.state.i = 0;
    rt.state.dirty = false;
    out = useNoticedList(host, count, key);
    frames.push(out);
    const effects = rt.state.effects.splice(0);
    for (const e of effects) e();
    if (rt.state.dirty || effects.length > 0) continue;
    await flush();
    if (!rt.state.dirty) break;
  }
  return { last: out, frames };
}
const item = (id: string) => ({ id, text: id, when: null, whenLabel: null, why: "", origin: "noticed", source: null, scope: "personal" });
const ids = (r: { items: { id: string }[] | null }) => r.items?.map((x) => x.id) ?? null;

describe("the noticed list's copy in the app", () => {
  it("keeps the last list while a newer one loads, so an open review is never swapped for a spinner", async () => {
    rt.state.slots = [];
    server.items = [item("a"), item("b"), item("c")] as never;
    expect(ids((await render("h1", 3, "k1")).last)).toEqual(["a", "b", "c"]);
    server.items = [item("b"), item("c")] as never; // "a" was decided: the server's next view says 2
    const next = await render("h1", 2, "k2");
    for (const frame of next.frames) expect(frame.items).not.toBeNull();
    expect(ids(next.last)).toEqual(["b", "c"]);
  });

  it("asks again whenever the key moves, whatever the count; forgets the list at zero", async () => {
    rt.state.slots = [];
    server.calls = 0;
    server.items = [item("x")] as never;
    expect(ids((await render("h2", 1, "a")).last)).toEqual(["x"]);
    server.items = [];
    await render("h2", 0, "b");
    server.items = [item("y")] as never; // something new is noticed later: the same count, a new key
    expect(ids((await render("h2", 1, "c")).last)).toEqual(["y"]);
    server.items = [item("z")] as never; // one decided elsewhere, one new: still 1, yet a new key
    expect(ids((await render("h2", 1, "d")).last)).toEqual(["z"]);
  });

  it("tries a failed ask again, and says it failed when it cannot be had", async () => {
    rt.state.slots = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    // A render, with the (fake) clock moved on meanwhile.
    const at = async (host: string, ms: number) => {
      const r = render(host, 1, "k");
      await vi.advanceTimersByTimeAsync(ms);
      return (await r).last;
    };
    try {
      server.fail = 1;
      server.calls = 0;
      server.items = [item("p")] as never;
      await at("h3", 5_000); // the first ask fails; the next, 3 s later, works
      expect(ids(await at("h3", 10))).toEqual(["p"]);
      expect(server.calls).toBe(2);
      server.fail = 9;
      server.calls = 0;
      await at("h4", 60_000);
      const out = await at("h4", 10);
      expect(out.items).toBeNull();
      expect(out.failed).toBe(true);
      expect(server.calls).toBe(3); // three tries; then nothing for a minute
      // A minute on, with hopkins answering again, the next thing that asks (a review opening) gets it.
      server.fail = 0;
      await vi.advanceTimersByTimeAsync(61_000);
      rt.state.slots = [];
      await at("h4", 10);
      expect(ids(await at("h4", 10))).toEqual(["p"]);
    } finally {
      vi.useRealTimers();
      server.fail = 0;
    }
  });

});

describe("the review's copy keeps its labels fresh", () => {
  it("asks again for a list older than the review allows, showing the old one meanwhile", async () => {
    rt.state.slots = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      server.calls = 0;
      server.items = [item("old")] as never;
      const first = render("h5", 1, "k");
      await vi.advanceTimersByTimeAsync(10);
      expect(ids((await first).last)).toEqual(["old"]);
      server.items = [item("new")] as never; // the same key: only the clock moved on
      vi.setSystemTime(Date.now() + 6 * 60_000);
      rt.state.slots = [];
      const frames: (string[] | null)[] = [];
      for (let k = 0; k < 3; k++) {
        rt.state.i = 0;
        const r = (await import("../client/live")).useNoticedList("h5", 1, "k", true, 5 * 60_000);
        frames.push(ids(r));
        for (const e of rt.state.effects.splice(0)) e();
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(frames[0]).toEqual(["old"]); // shown at once
      expect(frames.at(-1)).toEqual(["new"]); // then the fresh one
      expect(server.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the store, under failure", () => {
  const DAY = 86_400_000;
  const done = (now: number, instructions: string): Task =>
    ({ id: "t_1", text: "old job", instructions, scope: "personal", state: "done", tz: "UTC", dueAt: now - 5 * DAY, cwd: "/tmp", agentId: "a1", attempts: 1, createdAt: now - 5 * DAY, updatedAt: now - 5 * DAY, finishedAt: now - 5 * DAY, source: { via: "agent", at: now - 5 * DAY } }) as Task;

  it("a lazy write that fails is logged, never thrown out of its timer; the next save writes it", () => {
    const dir = tmpDir();
    const store = new Store(dir, silentLogger);
    store.load();
    store.save();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const open = vi.spyOn(fs, "openSync");
    try {
      store.putTask({ ...done(Date.now(), "brief"), state: "running", finishedAt: undefined });
      store.saveSoon();
      open.mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      });
      expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
    } finally {
      open.mockRestore();
      vi.useRealTimers();
    }
    store.save();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).tasks).toHaveLength(1);
  });

  it("syncs an archive line to disk before the state that no longer holds the text is renamed into place", () => {
    const dir = tmpDir();
    const now = Date.now();
    const seed = new Store(dir, silentLogger);
    seed.load();
    seed.save();
    const again = new Store(dir, silentLogger);
    again.load();
    again.putTask(done(now, "the whole brief ".repeat(50)));
    again.save();
    const log: string[] = [];
    const fds = new Map<number, string>();
    const real = { openSync: fs.openSync.bind(fs), fsyncSync: fs.fsyncSync.bind(fs), renameSync: fs.renameSync.bind(fs) };
    const open = vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const fd = (real.openSync as (...a: unknown[]) => number)(p, ...rest);
      fds.set(fd, path.relative(dir, String(p)) || ".");
      return fd;
    }) as never);
    const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
      log.push(`fsync ${fds.get(fd)}`);
      return real.fsyncSync(fd);
    }) as never);
    const rename = vi.spyOn(fs, "renameSync").mockImplementation(((a: fs.PathLike, b: fs.PathLike) => {
      log.push(`rename ${path.relative(dir, String(a))}`);
      return real.renameSync(a, b);
    }) as never);
    try {
      const store = new Store(dir, silentLogger);
      store.load();
      expect(store.getTask("t_1")!.instructions).toBe("");
    } finally {
      for (const s of [open, fsync, rename]) s.mockRestore();
    }
    const month = new Date(now).toISOString().slice(0, 7);
    expect(log.indexOf(`fsync archive/briefs-${month}.jsonl`)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`fsync archive/briefs-${month}.jsonl`)).toBeLessThan(log.indexOf(`rename state.json.tmp-${process.pid}`));
  });

  it("keeps the previous file as the backup by link: the same file, not a copy", () => {
    const dir = tmpDir();
    const store = new Store(dir, silentLogger);
    store.load();
    store.save();
    const before = fs.statSync(path.join(dir, "state.json")).ino;
    store.save();
    expect(fs.statSync(path.join(dir, "state.json.bak")).ino).toBe(before);
  });

  it("keeps the brief of a one-off made from a recurring task's backstop (the series recognises it by its brief)", () => {
    const dir = tmpDir();
    const now = Date.now();
    const brief = `${BACKSTOP_MARK} (series s_abc123): "accounts auth refresh", 5 times a day.`;
    const seed = new Store(dir, silentLogger);
    seed.load();
    seed.putTask(done(now, brief));
    seed.save();
    const store = new Store(dir, silentLogger);
    store.load();
    expect(store.getTask("t_1")!.instructions).toBe(brief);
    // The mark is the series' own words: the two never drift apart.
    const series = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../server/series.ts"), "utf8");
    expect(series).toContain(`const BACKSTOP_HEAD = "${BACKSTOP_MARK}"`);
  });
});

describe("the run label", () => {
  it("lower-cases only the day words inside 'Since …', never a weekday's name", () => {
    expect(runLabel({ state: "running", day: "Mon 30 Nov", time: "10:57pm" })).toBe("Since Mon 30 Nov 10:57pm");
    expect(runLabel({ state: "running", day: "Yesterday", time: "10:57pm" })).toBe("Since yesterday 10:57pm");
  });
});
