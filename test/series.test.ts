import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { silentLogger } from "../server/log";
import { flightOf, quietMatch, sameRule, SeriesBook } from "../server/series";
import { fewWords, seriesItem, seriesLine } from "../server/series-view";
import { Store } from "../server/store";
import { Tasks } from "../server/tasks";
import { Recaps } from "../server/recaps";
import { recapCueText, taskCueText, taskPrompt, quote } from "../server/prompts";
import { buildDay, buildDays, comingBetween, basketBetween, parseDate } from "../server/desk";
import { buildRuns } from "../server/runs";
import { buildToday } from "../server/today";
import { describeTaskRepeat, nextTaskOccurrence, parseTaskRepeat, upcomingTimes, validateTaskRepeat, type TaskRepeat } from "../shared/series";
import { parseLocalIso, zonedToInstant } from "../shared/time";
import type { Series, Task } from "../shared/model";
import { idFactory, setup } from "./helpers";

const IST = "Asia/Kolkata";
const SLOTS = ["01:00", "06:00", "11:00", "16:00", "21:00"];
const ist = (iso: string) => zonedToInstant(parseLocalIso(iso)!, IST);
const fmt = (t: number) => new Date(t + 5.5 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

const AUTH_BRIEF = "cloud accounts authentication refresh (scheduled run). Use the skill; refresh only what expired. Rules 1-5 and 7 verbatim.";

function world(startIso = "2026-12-04T13:00", cfg = {}) {
  const env = setup(new Date(ist(startIso)).toISOString(), { personalFolder: fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "hk-series-")), ...cfg });
  const tasks = new Tasks(env.store, env.reminders, env.clock, env.config);
  const book = new SeriesBook(env.store, tasks, env.reminders, env.clock, env.config, silentLogger, idFactory());
  const source = { via: "thread" as const, agentId: "thread", agentTitle: "hopkins", at: env.clock.now() };
  const auth = (extra: Record<string, unknown> = {}) => {
    const r = book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: "daily", at: SLOTS, ...extra }, source, "personal");
    if (!r.ok) throw new Error(r.error);
    return r.series;
  };
  const runs = (id: string) => env.store.tasks().filter((t) => t.series?.id === id);
  const tick = (ms = 15_000) => {
    env.clock.advance(ms);
    book.tick(env.clock.now());
  };
  /** Moves the clock on in 15-second ticks, as the scheduler does. */
  const pass = (ms: number) => {
    const end = env.clock.now() + ms;
    while (env.clock.now() < end) tick(Math.min(15_000, end - env.clock.now()));
  };
  const settle = (t: Task, patch: Partial<Task>) => env.store.putTask({ ...t, ...patch, updatedAt: env.clock.now() });
  return { env, tasks, book, source, auth, runs, tick, pass, settle };
}

describe("when a recurring task is due", () => {
  it("several times a day: the auth slots, in IST, and the next ten match the one-off schedule", () => {
    const anchor = parseLocalIso("2026-12-04T13:00")!;
    const rule: TaskRepeat = { every: "day", at: SLOTS };
    const ten = upcomingTimes(anchor, rule, ist("2026-12-04T13:00"), IST, 10).map(fmt);
    expect(ten).toEqual([
      "2026-12-04 16:00",
      "2026-12-04 21:00",
      "2026-12-05 01:00",
      "2026-12-05 06:00",
      "2026-12-05 11:00",
      "2026-12-05 16:00",
      "2026-12-05 21:00",
      "2026-12-06 01:00",
      "2026-12-06 06:00",
      "2026-12-06 11:00",
    ]);
    // Exactly on a slot is not "after" it: the next one.
    expect(fmt(nextTaskOccurrence(anchor, rule, ist("2026-12-04T16:00"), IST)!)).toBe("2026-12-04 21:00");
    expect(fmt(nextTaskOccurrence(anchor, rule, ist("2026-12-04T15:59"), IST)!)).toBe("2026-12-04 16:00");
  });

  it("starts at its anchor: no slot before it, even later the same day", () => {
    const anchor = parseLocalIso("2026-12-05T11:30")!;
    expect(fmt(nextTaskOccurrence(anchor, { every: "day", at: SLOTS }, ist("2026-12-04T13:00"), IST)!)).toBe("2026-12-05 16:00");
  });

  it("monthly on the 3rd at 10:00, from today to June", () => {
    const anchor = parseLocalIso("2027-01-03T10:00")!;
    const rule = parseTaskRepeat("on the 3rd of every month")!;
    expect(rule).toEqual({ every: "month", day: 3 });
    expect(upcomingTimes(anchor, rule, ist("2026-12-04T13:00"), IST, 6).map(fmt)).toEqual([
      "2027-01-03 10:00",
      "2027-02-03 10:00",
      "2027-03-03 10:00",
      "2027-04-03 10:00",
      "2027-05-03 10:00",
      "2027-06-03 10:00",
    ]);
  });

  it("an even interval is absolute time; until ends it", () => {
    const anchor = parseLocalIso("2026-12-04T13:00")!;
    expect(upcomingTimes(anchor, { every: "minute", interval: 2 }, ist("2026-12-04T13:00") - 1, IST, 3).map(fmt)).toEqual(["2026-12-04 13:00", "2026-12-04 13:02", "2026-12-04 13:04"]);
    expect(upcomingTimes(anchor, { every: "hour", interval: 5, until: "2026-12-05" }, ist("2026-12-04T13:00"), IST, 20).map(fmt)).toEqual([
      "2026-12-04 18:00",
      "2026-12-04 23:00",
      "2026-12-05 04:00",
      "2026-12-05 09:00",
      "2026-12-05 14:00",
      "2026-12-05 19:00",
    ]);
  });

  it("keeps wall-clock times across a daylight-saving change (New York, 8 Mar 2026)", () => {
    const ny = "America/New_York";
    const anchor = parseLocalIso("2026-03-07T00:00")!;
    const times = upcomingTimes(anchor, { every: "day", at: ["01:00", "09:00"] }, zonedToInstant(anchor, ny), ny, 4);
    const local = times.map((t) => new Intl.DateTimeFormat("en-GB", { timeZone: ny, dateStyle: "short", timeStyle: "short" }).format(t));
    expect(local).toEqual(["07/03/2026, 01:00", "07/03/2026, 09:00", "08/03/2026, 01:00", "08/03/2026, 09:00"]);
    // 1am to 9am on the change day is 7 real hours, not 8: wall clock kept.
    expect(times[3]! - times[2]!).toBe(7 * 3_600_000);
  });

  it("on weekdays only, twice a day", () => {
    const anchor = parseLocalIso("2026-12-04T00:00")!; // a Friday
    const rule = parseTaskRepeat("weekdays at 9am and 5pm")!;
    expect(rule).toEqual({ every: "week", on: ["mon", "tue", "wed", "thu", "fri"], at: ["09:00", "17:00"] });
    expect(upcomingTimes(anchor, rule, ist("2026-12-04T12:00"), IST, 3).map(fmt)).toEqual(["2026-12-04 17:00", "2026-12-07 09:00", "2026-12-07 17:00"]);
  });
});

describe("the repeat in plain words", () => {
  const anchor = parseLocalIso("2026-12-04T13:00")!;
  it("uneven slots are honest: 5 times a day, with the times", () => {
    const w = describeTaskRepeat({ every: "day", at: SLOTS }, anchor);
    expect(w.short).toBe("5 times a day");
    expect(w.times).toBe("1am, 6am, 11am, 4pm and 9pm");
    expect(w.full).toBe("5 times a day, at 1am, 6am, 11am, 4pm and 9pm");
  });
  it("even slots round the clock say the gap; intervals say themselves", () => {
    expect(describeTaskRepeat({ every: "day", at: ["00:00", "06:00", "12:00", "18:00"] }, anchor).short).toBe("every 6 hours");
    expect(describeTaskRepeat({ every: "hour", interval: 5 }, anchor).short).toBe("every 5 hours");
    expect(describeTaskRepeat({ every: "minute", interval: 2, count: 3 }, anchor).short).toBe("every 2 minutes, 3 times in all");
  });
  it("one time a day reads as a reminder does", () => {
    expect(describeTaskRepeat({ every: "month", day: 3 }, parseLocalIso("2027-01-03T10:00")!).short).toBe("on the 3rd of every month");
    expect(describeTaskRepeat({ every: "day", at: ["23:00"] }, anchor).short).toBe("every day");
    expect(describeTaskRepeat({ every: "week", on: ["mon", "tue", "wed", "thu", "fri"], at: ["09:00", "17:00"] }, anchor).short).toBe("twice a day on weekdays");
    expect(describeTaskRepeat({ every: "day", at: SLOTS, until: "2027-01-31" }, anchor).short).toBe("5 times a day, until 31 Jan 2027");
  });
  it("reads what agents write, and refuses what does not fit", () => {
    expect(parseTaskRepeat("every 5 hours")).toEqual({ every: "hour", interval: 5 });
    expect(parseTaskRepeat("hourly")).toEqual({ every: "hour" });
    expect(parseTaskRepeat("every 2 minutes")).toEqual({ every: "minute", interval: 2 });
    expect(parseTaskRepeat("5 times a day at 01:00, 06:00, 11:00, 16:00 and 21:00")).toEqual({ every: "day", at: SLOTS });
    expect(parseTaskRepeat("daily at 1am, 6am and 9pm")).toEqual({ every: "day", at: ["01:00", "06:00", "21:00"] });
    expect(parseTaskRepeat("whenever")).toBeNull();
    expect(validateTaskRepeat({ every: "hour", at: ["01:00"] })).toMatch(/does not go with/);
    expect(validateTaskRepeat({ every: "day", at: ["25:00"] })).toMatch(/times must be/);
    expect(sameRule({ every: "day", at: SLOTS }, { at: SLOTS, every: "day" })).toBe(true);
  });
});

describe("a series' runs", () => {
  it("one run per slot, each an ordinary task linked to its series, never two for one time", () => {
    const w = world();
    const s = w.auth();
    expect(fmt(s.nextAt!)).toBe("2026-12-04 16:00");
    w.pass(3 * 3_600_000 - 15_000); // 15:59:45
    expect(w.runs(s.id)).toHaveLength(0);
    w.tick(); // 16:00
    const [run] = w.runs(s.id);
    expect(run).toMatchObject({ state: "scheduled", text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, series: { id: s.id, at: ist("2026-12-04T16:00") } });
    expect(run!.dueAt).toBe(ist("2026-12-04T16:00"));
    expect(run!.lateFrom).toBeUndefined();
    // Ticking on does not make a second one for the same time.
    w.pass(5 * 60_000);
    expect(w.runs(s.id)).toHaveLength(1);
    expect(fmt(w.book.get(s.id)!.nextAt!)).toBe("2026-12-04 21:00");
  });

  it("a time missed while offline runs late inside the grace, and is skipped with a note outside it", () => {
    const w = world();
    const s = w.auth();
    // hopkins is down from 15:50 to 16:40 (inside 90 minutes): the 4pm run starts late, once.
    w.env.clock.set(new Date(ist("2026-12-04T16:40")).toISOString());
    w.book.tick(w.env.clock.now());
    const [late] = w.runs(s.id);
    expect(late).toMatchObject({ lateFrom: ist("2026-12-04T16:00"), dueAt: ist("2026-12-04T16:40") });
    w.settle(late!, { state: "done", report: "cloud auth: all healthy", finishedAt: w.env.clock.now() });
    // Down from 20:50 to 23:00 (past 90 minutes after 9pm): skipped, with why; nothing runs late.
    w.env.clock.set(new Date(ist("2026-12-04T23:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(1);
    const after = w.book.get(s.id)!;
    expect(after.skips.at(-1)).toMatchObject({ at: ist("2026-12-04T21:00"), why: "hopkins was offline then" });
    expect(fmt(after.nextAt!)).toBe("2026-12-05 01:00");
  });

  it("a long outage is one note, and only the latest time (if recent) runs", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-05T11:20")).toISOString()); // missed 4pm, 9pm, 1am, 6am; 11am is 20 min ago
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(1);
    expect(w.runs(s.id)[0]).toMatchObject({ series: { at: ist("2026-12-05T11:00") }, lateFrom: ist("2026-12-05T11:00") });
    expect(w.book.get(s.id)!.skips).toEqual([{ at: ist("2026-12-04T16:00"), why: "hopkins was offline then", count: 4 }]);
  });

  it("single flight: a run still going holds the next time back, visibly", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const [first] = w.runs(s.id);
    w.settle(first!, { state: "running", agentId: "a1", startedAt: w.env.clock.now() });
    w.env.clock.set(new Date(ist("2026-12-04T21:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(1);
    expect(w.book.get(s.id)!.skips.at(-1)).toMatchObject({ at: ist("2026-12-04T21:00"), why: "the previous run was still going" });
    const item = seriesItem(w.env.store, w.book.get(s.id)!, w.env.config(), w.env.clock.now());
    expect(item.last).toMatchObject({ kind: "skip", when: "9pm", line: "the previous run was still going" });
    expect(item.running).toMatchObject({ taskId: first!.id, since: "4pm" });
  });

  it("a run that asked something does not hold the next back; a pending retry gives way; a sign-in wait holds", () => {
    expect(flightOf({ state: "needs-you", report: "Which code?" } as Task)).toBe("idle");
    expect(flightOf({ state: "needs-you", hold: { kind: "sign-in", since: 0 } } as Task)).toBe("going");
    expect(flightOf({ state: "needs-you", hold: { kind: "paused", since: 0 } } as Task)).toBe("going");
    expect(flightOf({ state: "scheduled", retry: { n: 2, of: 3, why: "x", reason: "y" }, agentId: null } as Task)).toBe("retry");
    expect(flightOf({ state: "scheduled", hold: { kind: "resume", since: 0, agentId: "a" }, agentId: null } as Task)).toBe("going");
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const [first] = w.runs(s.id);
    // It failed and was set to try again at 9:30pm (later than the next run): the 9pm run replaces it.
    w.settle(first!, { state: "scheduled", agentId: null, dueAt: ist("2026-12-04T21:30"), retry: { n: 2, of: 3, why: "site down", reason: "in a while" }, report: "AWS SSO timed out" });
    w.env.clock.set(new Date(ist("2026-12-04T21:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const all = w.runs(s.id);
    expect(all).toHaveLength(2);
    expect(all.find((t) => t.id === first!.id)).toMatchObject({ state: "failed", report: "AWS SSO timed out" });
    expect(all.find((t) => t.id === first!.id)!.retry).toBeUndefined();
    // The 9pm run asks for a code and gets no answer: 1am still runs.
    const nine = all.find((t) => t.id !== first!.id)!;
    w.settle(nine, { state: "needs-you", agentId: "a2", report: "Which Authenticator code?" });
    w.env.clock.set(new Date(ist("2026-12-05T01:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(3);
  });

  it("count ends it after that many runs; until ends it after its date", () => {
    const w = world();
    const r = w.book.create({ text: "test series", instructions: "A harmless test that only reports done.", repeat: { every: "minute", interval: 2, count: 3 }, when: "in 2m" }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    for (let i = 0; i < 6; i++) {
      w.pass(2 * 60_000);
      for (const t of w.runs(r.series.id)) if (t.state === "scheduled") w.settle(t, { state: "done", report: "done", finishedAt: w.env.clock.now() });
    }
    expect(w.runs(r.series.id)).toHaveLength(3);
    expect(w.book.get(r.series.id)).toMatchObject({ state: "ended", endedWhy: "it ran 3 times", nextAt: null });
    const u = w.book.create({ text: "until test", instructions: "A harmless test that only reports done.", repeat: { every: "day", until: "2026-12-05" }, when: "today 6pm" }, w.source, "personal");
    if (!u.ok) throw new Error(u.error);
    w.env.clock.set(new Date(ist("2026-12-05T18:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.book.get(u.series.id)).toMatchObject({ state: "ended", endedWhy: "its last date has passed" });
  });

  it("pause holds it (the times in between are not run later); resume picks the next time", () => {
    const w = world();
    const s = w.auth();
    expect(w.book.pause(s.id).ok).toBe(true);
    w.env.clock.set(new Date(ist("2026-12-05T02:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(0);
    const r = w.book.resume(s.id);
    expect(r.ok && r.message).toBe("Resumed: cloud accounts auth refresh. Next run 6am.");
    w.env.clock.set(new Date(ist("2026-12-05T06:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id).map((t) => fmt(t.series!.at))).toEqual(["2026-12-05 06:00"]);
  });

  it("cancel stops what is to come and never touches a run at work or past runs", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const [first] = w.runs(s.id);
    w.settle(first!, { state: "running", agentId: "a1", startedAt: w.env.clock.now() });
    const r = w.book.cancel(s.id);
    expect(r.ok && r.message).toBe("Stopped repeating: cloud accounts auth refresh. Its runs so far are kept; the one at work finishes as usual.");
    expect(w.env.store.getTask(first!.id)!.state).toBe("running");
    w.env.clock.set(new Date(ist("2026-12-05T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(1);
    expect(w.book.cancel(s.id).ok).toBe(false);
  });

  it("a run made but never started (hopkins went down at once) is skipped past the grace, not run hours late", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(1);
    w.env.clock.set(new Date(ist("2026-12-04T17:45")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)).toHaveLength(0);
    expect(w.book.get(s.id)!.skips.at(-1)).toMatchObject({ at: ist("2026-12-04T16:00"), why: "hopkins was offline then" });
  });

  it("restart-safe: a new process reading the file makes no second run for a time already handled", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00:10")).toISOString());
    w.book.tick(w.env.clock.now());
    const store = new Store(w.env.dir, silentLogger);
    store.load();
    const tasks = new Tasks(store, w.env.reminders, w.env.clock, w.env.config);
    const book = new SeriesBook(store, tasks, w.env.reminders, w.env.clock, w.env.config, silentLogger, idFactory());
    book.tick(w.env.clock.now());
    w.env.clock.advance(60_000);
    book.tick(w.env.clock.now());
    expect(store.tasks().filter((t) => t.series?.id === s.id)).toHaveLength(1);
    expect(book.get(s.id)!.doneUpTo).toBe(ist("2026-12-04T16:00"));
  });

  it("the same series asked for twice is one series (migration is idempotent)", () => {
    const w = world();
    const a = w.auth();
    const b = w.book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: { at: [...SLOTS].reverse(), every: "day" } }, w.source, "personal");
    expect(b.ok && b.duplicate).toBe(true);
    expect(b.ok && b.series.id).toBe(a.id);
    expect(w.env.store.series()).toHaveLength(1);
  });

  it("refuses a deadline, a past start, an unreadable repeat; needs a start for an interval", () => {
    const w = world();
    const base = { text: "x task", instructions: "A harmless brief of enough length." };
    expect(w.book.create({ ...base, repeat: "daily", at: SLOTS, by: "tomorrow 9am" }, w.source, "personal")).toMatchObject({ ok: false });
    expect(w.book.create({ ...base, repeat: "every 5 hours" }, w.source, "personal")).toMatchObject({ ok: false, needsTime: true });
    expect(w.book.create({ ...base, repeat: "sometimes" }, w.source, "personal")).toMatchObject({ ok: false });
    expect(w.book.create({ ...base, repeat: "daily", when: "yesterday 9am" }, w.source, "personal")).toMatchObject({ ok: false });
  });
});

describe("the store keeps series safely", () => {
  it("loads a file from before series, keeps a later release's fields, and sets aside one it cannot read", () => {
    const w = world();
    const s = w.auth();
    const file = path.join(w.env.dir, "state.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.series[0].laterField = { keep: "me" };
    raw.series.push({ id: "s_broken", nonsense: true });
    fs.writeFileSync(file, JSON.stringify(raw));
    const store = new Store(w.env.dir, silentLogger);
    store.load();
    expect(store.series()).toHaveLength(1);
    store.save();
    const again = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(again.series[0].laterField).toEqual({ keep: "me" });
    expect(again.seriesAside).toEqual([{ id: "s_broken", nonsense: true }]);
    // A file with no series at all (0.5.1) loads with none.
    delete raw.series;
    fs.writeFileSync(file, JSON.stringify(raw));
    const old = new Store(w.env.dir, silentLogger);
    old.load();
    expect(old.series()).toEqual([]);
    expect(s.id).toBeTruthy();
  });
});

describe("quiet when healthy", () => {
  it("a prefix (any case) or a /regex/; only done reports, never a question", () => {
    expect(quietMatch("cloud auth: all healthy", "cloud auth: all healthy.\n- 3 slots ahead")).toBe(true);
    expect(quietMatch("cloud auth: ALL healthy", "cloud auth: all healthy")).toBe(true);
    expect(quietMatch("cloud auth: all healthy", "cloud auth: AWS refreshed")).toBe(false);
    expect(quietMatch("/^cloud auth: all healthy\\.?$/", "cloud auth: all healthy\nslots missed: 2")).toBe(false);
    expect(quietMatch("/[/", "anything")).toBe(false);
    const w = world();
    const s = w.auth({ quiet: "cloud auth: all healthy" });
    const run = (patch: Partial<Task>) => ({ id: "t_x", series: { id: s.id, at: 0 }, ...patch }) as Task;
    expect(w.book.isQuiet(run({ state: "done", report: "cloud auth: all healthy" }))).toBe(true);
    expect(w.book.isQuiet(run({ state: "needs-you", report: "cloud auth: all healthy? which code" }))).toBe(false);
    expect(w.book.isQuiet(run({ state: "failed", report: "cloud auth: all healthy" }))).toBe(false);
    expect(w.book.isQuiet(run({ state: "done", report: "cloud auth: AWS refreshed" }))).toBe(false);
    // Off unless asked for.
    const off = w.book.create({ text: "other", instructions: "A harmless brief of enough length.", repeat: "daily", at: ["09:00"] }, w.source, "personal");
    expect(off.ok && w.book.isQuiet({ id: "t_y", state: "done", report: "cloud auth: all healthy", series: { id: off.series.id, at: 0 } } as Task)).toBe(false);
  });
});

describe("the views speak of a series once", () => {
  function day() {
    const w = world("2026-12-04T10:30");
    const s = w.auth();
    // Today: 11am done (all healthy), 4pm due later; the payslip series on the 3rd.
    const p = w.book.create({ text: "monthly payslip: file this month's payslip from the work mailbox into Nextcloud", instructions: "Monthly payslip filing. Follow the runbook exactly.", repeat: "on the 3rd of every month", when: "2027-01-03T10:00" }, w.source, "personal");
    if (!p.ok) throw new Error(p.error);
    w.env.clock.set(new Date(ist("2026-12-04T11:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const [eleven] = w.runs(s.id);
    w.settle(eleven!, { state: "done", agentId: "a11", startedAt: ist("2026-12-04T11:00"), finishedAt: ist("2026-12-04T11:03"), report: "cloud auth: all healthy" });
    w.env.clock.set(new Date(ist("2026-12-04T13:00")).toISOString());
    w.book.tick(w.env.clock.now());
    return { ...w, s, payslip: p.series };
  }

  it("Today: one row per series at its next run, with the repeat and the last run in a few words", () => {
    const w = day();
    const view = buildToday(w.env.store, w.env.reminders, w.env.config(), w.env.clock.now(), { running: true, lastTickAt: null, connected: true, problems: [] }, undefined, w.tasks);
    expect(view.series).toHaveLength(2);
    const auth = view.series!.find((x) => x.id === w.s.id)!;
    expect(auth).toMatchObject({ repeat: "5 times a day", times: "1am, 6am, 11am, 4pm and 9pm", day: "Today", time: "4pm", next: "4pm", last: { kind: "run", when: "11am", outcome: "done", line: "all healthy" } });
    const pay = view.series!.find((x) => x.id === w.payslip.id)!;
    expect(pay).toMatchObject({ repeat: "on the 3rd of every month", day: "Sun 3 Jan 2027", time: "10am", next: "Sun 3 Jan 2027, 10am", last: null });
    // No run of a series is a card of its own on the table.
    expect(view.tasks.filter((t) => t.state === "scheduled")).toHaveLength(0);
  });

  it("Day, Week and Month: one card a day per series, with that day's times", () => {
    const w = day();
    const now = w.env.clock.now();
    const coming = comingBetween(w.env.store, w.env.reminders, w.env.config(), now, ist("2026-12-04T00:00"), ist("2026-12-07T00:00"));
    expect(coming.map((c) => `${c.key.replace(/s_\d+/, "s")} ${c.time} ${c.series?.times.join(",")}`)).toEqual([
      "s:s@2026-12-04 4pm 4pm,9pm",
      "s:s@2026-12-05 1am 1am,6am,11am,4pm,9pm",
      "s:s@2026-12-06 1am 1am,6am,11am,4pm,9pm",
    ]);
    const days = buildDays(w.env.store, w.env.reminders, w.env.config(), now, w.env.store.backfill(), parseDate("2026-12-04")!, 3);
    expect(days.days.map((d) => d.coming)).toEqual([1, 1, 1]);
    const jan = buildDay(w.env.store, w.env.reminders, w.env.config(), now, parseDate("2027-01-03")!);
    expect(jan.coming.map((c) => [c.text.slice(0, 15), c.time])).toEqual([
      ["cloud accounts ", "1am"],
      ["monthly payslip", "10am"],
    ]);
  });

  it("the basket: a series' runs of one day are one card, the latest on its face", () => {
    const w = day();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const four = w.runs(w.s.id).find((t) => t.state === "scheduled")!;
    w.settle(four, { state: "done", agentId: "a16", startedAt: ist("2026-12-04T16:00"), finishedAt: ist("2026-12-04T16:04"), report: "cloud auth: AWS refreshed (expired 1h ago → live)." });
    const basket = basketBetween(w.env.store, w.env.config(), ist("2026-12-04T00:00"), ist("2026-12-05T00:00"));
    expect(basket).toHaveLength(1);
    expect(basket[0]).toMatchObject({ key: `s:${w.s.id}@2026-12-04`, time: "4:04pm", outcome: "done", detail: "cloud auth: AWS refreshed (expired 1h ago → live)." });
    expect(basket[0]!.series!.runs.map((r) => r.time)).toEqual(["4:04pm", "11:03am"]);
  });

  it("Runs: one entry for the series, its other runs folded under it", () => {
    const w = day();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    const four = w.runs(w.s.id).find((t) => t.state === "scheduled")!;
    w.settle(four, { state: "running", agentId: "a16", startedAt: ist("2026-12-04T16:00") });
    const runs = buildRuns(w.env.store, w.env.config(), w.env.clock.now()).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: four.id, state: "running", title: "cloud accounts auth refresh", series: { repeat: "5 times a day", runs: 2 } });
    expect(runs[0]!.earlier!.map((e) => e.agentId)).toEqual(["a11"]);
  });

  it("text: hopkins_task list has one line; the daily notes list it once with its times; the run's message says which run", () => {
    const w = day();
    const cfg = w.env.config();
    const now = w.env.clock.now();
    expect(seriesLine(w.env.store, w.book.get(w.s.id)!, cfg, now, quote)).toBe(
      `- ${w.s.id} · "cloud accounts auth refresh" · repeats 5 times a day, at 1am, 6am, 11am, 4pm and 9pm · next 4pm · last run 11am: done ("all healthy") · 1 run`,
    );
    const recaps = new Recaps(w.env.store, w.env.reminders, w.env.clock, w.env.config);
    w.env.clock.set(new Date(ist("2026-12-04T19:00")).toISOString());
    const data = recaps.compose("evening", w.env.clock.now());
    expect(data.series!.today).toEqual([{ text: "cloud accounts auth refresh", scope: "personal", times: ["9pm"], repeat: "5 times a day" }]);
    expect(data.series!.tomorrow.map((x) => x.times.join(" "))).toEqual(["1am 6am 11am 4pm 9pm"]);
    const cue = recapCueText({ id: "d_1", reminderIds: [], kind: "recap", createdAt: now, state: "pending", attempts: 0 }, data, w.env.clock.now(), cfg);
    expect(cue).toContain(`Tasks hopkins will do today:\n1. "cloud accounts auth refresh" at 9pm (it repeats: 5 times a day)`);
    expect(cue).toContain(`Tasks hopkins will do tomorrow:\n1. "cloud accounts auth refresh" at 1am, 6am, 11am, 4pm and 9pm (it repeats: 5 times a day)`);
    expect(cue.match(/cloud accounts auth refresh/g)).toHaveLength(2);
    const run = w.runs(w.s.id)[0]!;
    const told = taskCueText({ id: "d_2", reminderIds: [], kind: "note", task: { id: run.id, state: "done" }, createdAt: now, state: "pending", attempts: 0 }, run, w.env.clock.now(), cfg, { words: "5 times a day, at 1am, 6am, 11am, 4pm and 9pm", nextAt: ist("2026-12-04T21:00") });
    expect(told).toContain(`1. "cloud accounts auth refresh" (the 11am run of a task that repeats 5 times a day, at 1am, 6am, 11am, 4pm and 9pm; next run today 9pm)`);
    expect(told).toContain(`the run's time ("cloud auth refresh, 4pm run: …")`);
    const prompt = taskPrompt(run, cfg, now, "5 times a day, at 1am, 6am, 11am, 4pm and 9pm");
    expect(prompt).toContain(": this is the 11am run of a task that repeats (5 times a day, at 1am, 6am, 11am, 4pm and 9pm). hopkins starts every run of it by itself: never schedule runs of it.");
    expect(prompt).toContain(AUTH_BRIEF);
  });

  it("a report in a few words", () => {
    expect(fewWords("cloud auth: all healthy")).toBe("all healthy");
    expect(fewWords("- AWS refreshed; GCP left alone\n- second bullet")).toBe("AWS refreshed; GCP left alone");
    expect(fewWords("Nov 2026 payslip filed as '2026-11-November.pdf' in current/job/work/payslip with a link that is very long indeed")).toBe("Nov 2026 payslip filed as '2026-11-November.pdf' in current/job/work/payslip with a link…");
  });
});

// Keeps the typed import used when a test above changes.
export type { Series };

describe("the backstop: if an older hopkins comes back, the series does not silently stop", () => {
  const raw = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const backstops = (dir: string) => raw(dir).tasks.filter((t: Task) => t.dormant);

  it("a dormant one-off at the next time: in the file for an older hopkins, invisible to this one", () => {
    const w = world();
    const s = w.auth();
    const [b] = backstops(w.env.dir);
    expect(b).toMatchObject({ text: "cloud accounts auth refresh (backstop)", state: "scheduled", attempts: 0, agentId: null, dueAt: ist("2026-12-04T16:00"), dormant: { series: s.id } });
    expect(b.instructions.startsWith(`This is the backstop of a recurring task (series ${s.id}): "cloud accounts auth refresh", 5 times a day, at 1am, 6am, 11am, 4pm and 9pm.`)).toBe(true);
    expect(b.instructions).toContain(`named "cloud accounts auth refresh (backstop)" and with this whole text as its brief`);
    expect(b.instructions.endsWith(AUTH_BRIEF)).toBe(true);
    // This release never sees it: not a task, not on any view, never started.
    expect(w.env.store.tasks().some((t) => t.dormant)).toBe(false);
    expect(w.env.store.getTask(b.id)).toBeUndefined();
    const view = buildToday(w.env.store, w.env.reminders, w.env.config(), w.env.clock.now(), { running: true, lastTickAt: null, connected: true, problems: [] }, undefined, w.tasks);
    expect(view.tasks).toHaveLength(0);
    expect(comingBetween(w.env.store, w.env.reminders, w.env.config(), w.env.clock.now(), w.env.clock.now(), ist("2026-12-05T00:00")).map((c) => c.text)).toEqual(["cloud accounts auth refresh"]);
    // A reload keeps exactly one, still hidden.
    const again = new Store(w.env.dir, silentLogger);
    again.load();
    again.save();
    expect(backstops(w.env.dir)).toHaveLength(1);
    expect(again.tasks()).toHaveLength(0);
  });

  it("moves on with the series, and goes when it pauses, ends or is cancelled", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(backstops(w.env.dir).map((b: Task) => fmt(b.dueAt))).toEqual(["2026-12-04 21:00"]);
    w.book.pause(s.id);
    expect(backstops(w.env.dir)).toHaveLength(0);
    w.book.resume(s.id);
    expect(backstops(w.env.dir).map((b: Task) => fmt(b.dueAt))).toEqual(["2026-12-04 21:00"]);
    w.book.cancel(s.id);
    expect(backstops(w.env.dir)).toHaveLength(0);
    const r = w.book.create({ text: "count test", instructions: "A harmless test that only reports done.", repeat: { every: "minute", interval: 2, count: 1 }, when: "in 2m" }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    expect(backstops(w.env.dir)).toHaveLength(1);
    w.pass(3 * 60_000);
    expect(w.book.get(r.series.id)!.state).toBe("ended");
    expect(backstops(w.env.dir)).toHaveLength(0);
  });

  it("back on this release after an older one ran it: its one-offs are called off, the series runs on, one schedule", () => {
    const w = world();
    const s = w.auth();
    const file = path.join(w.env.dir, "state.json");
    const state = raw(w.env.dir);
    // An older hopkins ran the backstop at 4pm, and its run made the one-offs it was told to.
    const b = state.tasks.find((t: Task) => t.dormant);
    b.state = "done";
    b.attempts = 1;
    b.agentId = "old-agent";
    b.report = "cloud auth: all healthy. hopkins fell back to one-off tasks.";
    const oneOff = (iso: string) => ({ ...b, id: `t_old${iso.slice(11, 13)}`, state: "scheduled", attempts: 0, agentId: null, report: undefined, dormant: undefined, dueAt: ist(iso) });
    state.tasks.push(oneOff("2026-12-04T21:00"), oneOff("2026-12-05T01:00"));
    fs.writeFileSync(file, JSON.stringify(state));
    const store = new Store(w.env.dir, silentLogger);
    store.load();
    expect(store.getTask(b.id)).toMatchObject({ state: "done" }); // started by the older one: an ordinary task now
    const book = new SeriesBook(store, new Tasks(store, w.env.reminders, w.env.clock, w.env.config), w.env.reminders, w.env.clock, w.env.config, silentLogger, idFactory());
    w.env.clock.set(new Date(ist("2026-12-04T16:30")).toISOString());
    book.tick(w.env.clock.now());
    expect(store.getTask("t_old21")).toMatchObject({ state: "cancelled", error: "hopkins runs the recurring task again" });
    expect(store.getTask("t_old01")).toMatchObject({ state: "cancelled" });
    const fresh = raw(w.env.dir).tasks.filter((t: Task) => t.dormant && t.state === "scheduled");
    expect(fresh).toHaveLength(1);
    expect(fresh[0].id).not.toBe(b.id);
    expect(new Set(raw(w.env.dir).tasks.map((t: Task) => t.id)).size).toBe(raw(w.env.dir).tasks.length);
    // The 4pm job was done by the older hopkins: not run again; the series goes on at 9pm.
    expect(store.tasks().filter((t) => t.series?.id === s.id)).toHaveLength(0);
    expect(book.get(s.id)).toMatchObject({ doneUpTo: ist("2026-12-04T16:00"), nextAt: ist("2026-12-04T21:00") });
    // ...and the times of the one-offs it called off are the series' to run: 9pm and 1am both run (review P0).
    for (let t = ist("2026-12-04T16:30"); t <= ist("2026-12-05T01:05"); t += 15_000) {
      w.env.clock.t = t;
      book.tick(t);
      // As the runner would: each run starts and finishes.
      for (const r of store.tasks()) if (r.series?.id === s.id && r.state === "scheduled") store.putTask({ ...r, state: "done", attempts: 1, agentId: `a-${r.id}`, report: "cloud auth: all healthy", finishedAt: t });
    }
    expect(store.tasks().filter((t) => t.series?.id === s.id).map((t) => fmt(t.series!.at))).toEqual(["2026-12-04 21:00", "2026-12-05 01:00"]);
  });
});

describe("review fixes", () => {
  it("a paused series asked for again is not 'already set': it says to resume it", () => {
    const w = world();
    const s = w.auth();
    w.book.pause(s.id);
    const again = w.book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: "daily", at: SLOTS }, w.source, "personal");
    expect(again).toMatchObject({ ok: false });
    expect(!again.ok && again.error).toContain(`resume it (action resume, id ${s.id})`);
    expect(w.book.preview(w.book.get(s.id)!, 5)).toEqual([]);
  });

  it("an extra run now does not count toward count; runs never exceed it", () => {
    const w = world();
    const r = w.book.create({ text: "count test", instructions: "A harmless test that only reports done.", repeat: { every: "minute", interval: 2, count: 3 }, when: "in 2m" }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    expect(w.book.runNow(r.series.id).ok).toBe(true);
    const done = () => {
      for (const t of w.runs(r.series.id)) if (t.state === "scheduled") w.settle(t, { state: "done", report: "done", finishedAt: w.env.clock.now() });
    };
    done();
    // It is the last run, and none of the three: "last run 10:30am: done · 0 runs" read like a mistake.
    const line = seriesLine(w.env.store, w.book.get(r.series.id)!, w.env.config(), w.env.clock.now(), quote);
    expect(line).toMatch(/ · last run [^·]+: done \("done"\)$/);
    for (let i = 0; i < 6; i++) {
      w.pass(2 * 60_000);
      done();
    }
    expect(w.book.get(r.series.id)).toMatchObject({ state: "ended", runs: 3, endedWhy: "it ran 3 times" });
    expect(w.runs(r.series.id)).toHaveLength(4); // 3 on schedule + the extra one
  });

  it("a run's id comes from its series and its minute (a second process making the same run makes the same task)", () => {
    const w = world();
    const s = w.auth();
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    w.book.tick(w.env.clock.now());
    expect(w.runs(s.id)[0]!.id).toBe(`t_${s.id.slice(2)}${Math.floor(ist("2026-12-04T16:00") / 60_000).toString(36)}`);
  });

  it("only the first time skipped in a row is told; a dropped retry is told", () => {
    const told: string[] = [];
    const w = world();
    const book = new SeriesBook(w.env.store, w.tasks, w.env.reminders, w.env.clock, w.env.config, silentLogger, idFactory(), (text) => void told.push(text));
    const r = book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: "daily", at: SLOTS }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    const at = (iso: string) => {
      w.env.clock.set(new Date(ist(iso)).toISOString());
      book.tick(w.env.clock.now());
    };
    at("2026-12-04T16:00");
    const [four] = w.runs(r.series.id);
    w.settle(four!, { state: "running", agentId: "a1", startedAt: ist("2026-12-04T16:00") });
    at("2026-12-04T21:00");
    at("2026-12-05T01:00");
    expect(told).toEqual([`"cloud accounts auth refresh": skipped the 9pm run: the previous run was still going. Next run tomorrow 1am.`]);
    // It fails at 1:30am and is set to try again at 2am; hopkins is down until 3:40am: the retry is dropped, and said.
    w.settle(w.env.store.getTask(four!.id)!, { state: "scheduled", agentId: null, dueAt: ist("2026-12-05T02:00"), retry: { n: 2, of: 3, why: "x", reason: "y" } });
    at("2026-12-05T03:40");
    expect(told.at(-1)).toBe(`"cloud accounts auth refresh": the retry of yesterday's 4pm run did not run (hopkins was offline then); the next run is 6am.`);
    // A run went again (6am), then 11am is skipped behind it: told again (a new streak).
    at("2026-12-05T06:00");
    const six = w.runs(r.series.id).find((t) => t.series!.at === ist("2026-12-05T06:00"))!;
    w.settle(six, { state: "running", agentId: "a6", startedAt: ist("2026-12-05T06:00") });
    at("2026-12-05T11:00");
    expect(told.at(-1)).toBe(`"cloud accounts auth refresh": skipped the 11am run: the previous run was still going. Next run 4pm.`);
    expect(told).toHaveLength(3);
  });

  it("quiet never ends a story they were told: after a retry notice, a question or a stall, the outcome is told", () => {
    const w = world();
    const s = w.auth({ quiet: "cloud auth: all healthy" });
    const run = (patch: Partial<Task>) => ({ id: "t_x", series: { id: s.id, at: 0 }, state: "done", report: "cloud auth: all healthy", ...patch }) as Task;
    expect(w.book.isQuiet(run({}))).toBe(true);
    expect(w.book.isQuiet(run({ told: 1 }))).toBe(false);
    expect(w.book.isQuiet(run({ tries: [{ at: 0, outcome: "failed", why: "x" }] }))).toBe(false);
    expect(w.book.isQuiet(run({ answer: { text: "123456", at: 0, via: "today", messageId: "m", state: "picked-up" } }))).toBe(false);
  });

  it("a series set aside as unreadable is read again on the next load", () => {
    const w = world();
    w.auth();
    const file = path.join(w.env.dir, "state.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const good = raw.series[0];
    raw.series = [];
    raw.seriesAside = [good];
    fs.writeFileSync(file, JSON.stringify(raw));
    const store = new Store(w.env.dir, silentLogger);
    store.load();
    expect(store.series().map((x) => x.id)).toEqual([good.id]);
  });
});

describe("review round 2", () => {
  it("a run made but never started, dropped past the grace, is told once, and the next skip in that outage is not", () => {
    const told: string[] = [];
    const w = world();
    const book = new SeriesBook(w.env.store, w.tasks, w.env.reminders, w.env.clock, w.env.config, silentLogger, idFactory(), (text) => void told.push(text));
    const r = book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: "daily", at: SLOTS }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    w.env.clock.set(new Date(ist("2026-12-04T16:00")).toISOString());
    book.tick(w.env.clock.now()); // the 4pm run is made; hopkins goes down before it starts
    w.env.clock.set(new Date(ist("2026-12-04T23:00")).toISOString());
    book.tick(w.env.clock.now());
    expect(book.get(r.series.id)!.skips.map((k) => fmt(k.at))).toEqual(["2026-12-04 16:00", "2026-12-04 21:00"]);
    // One note for the tick, said after the schedule moved: both skips, and the real next run (review round 3).
    expect(told).toEqual([`"cloud accounts auth refresh": skipped the 4pm run and the 9pm run: hopkins was offline then. Next run tomorrow 1am.`]);
    // The next run made starts a new streak.
    w.env.clock.set(new Date(ist("2026-12-05T01:00")).toISOString());
    book.tick(w.env.clock.now());
    const one = w.runs(r.series.id).find((t) => t.series!.at === ist("2026-12-05T01:00"))!;
    w.settle(one, { state: "running", agentId: "a1", startedAt: ist("2026-12-05T01:00") });
    w.env.clock.set(new Date(ist("2026-12-05T06:00")).toISOString());
    book.tick(w.env.clock.now());
    expect(told).toHaveLength(2);
    expect(told[1]).toContain("skipped the 6am run: the previous run was still going");
  });

  it("an older hopkins's one-off between tries, or blocked on a prerequisite, is taken back too", () => {
    const w = world();
    const s = w.auth();
    const b = JSON.parse(fs.readFileSync(path.join(w.env.dir, "state.json"), "utf8")).tasks.find((t: Task) => t.dormant);
    const base = { ...b, dormant: undefined, text: "cloud accounts auth refresh (backstop)" };
    w.env.store.putTask({ ...base, id: "t_retry", state: "scheduled", attempts: 1, agentId: null, retry: { n: 2, of: 3, why: "x", reason: "y" }, dueAt: ist("2026-12-04T17:00") });
    w.env.store.putTask({ ...base, id: "t_prereq", state: "needs-you", attempts: 0, agentId: null, hold: { kind: "prereq", since: 0, missing: ["gpg"] }, dueAt: ist("2026-12-04T21:00") });
    w.env.store.putTask({ ...base, id: "t_working", state: "running", attempts: 1, agentId: "a", dueAt: ist("2026-12-04T13:00") });
    w.tick();
    expect(w.env.store.getTask("t_retry")!.state).toBe("cancelled");
    expect(w.env.store.getTask("t_prereq")!.state).toBe("cancelled");
    expect(w.env.store.getTask("t_working")!.state).toBe("running");
    expect(s.id).toBeTruthy();
  });
});

describe("review round 3", () => {
  it("a fallback cancelled between tries does not swallow a slot: its retry time is not a run", () => {
    const told: string[] = [];
    const w = world();
    const book = new SeriesBook(w.env.store, w.tasks, w.env.reminders, w.env.clock, w.env.config, silentLogger, idFactory(), (t) => void told.push(t));
    const r = book.create({ text: "cloud accounts auth refresh", instructions: AUTH_BRIEF, repeat: "daily", at: SLOTS }, w.source, "personal");
    if (!r.ok) throw new Error(r.error);
    // Left by an older hopkins: a one-off that ran at 4pm, failed, and is set to be tried again at 9:05pm.
    w.env.store.putTask({ id: "t_oldre", text: "cloud accounts auth refresh (backstop)", instructions: "x", scope: "personal", state: "scheduled", tz: IST, dueAt: ist("2026-12-04T21:05"), cwd: r.series.cwd, agentId: null, attempts: 1, retry: { n: 2, of: 3, why: "SSO down", reason: "later" }, createdAt: w.env.clock.now(), updatedAt: w.env.clock.now(), source: w.source });
    w.env.clock.set(new Date(ist("2026-12-04T17:00")).toISOString());
    book.tick(w.env.clock.now());
    expect(w.env.store.getTask("t_oldre")!.state).toBe("cancelled");
    for (const t of w.env.store.tasks().filter((x) => x.series)) w.env.store.putTask({ ...t, state: "done", attempts: 1, agentId: "a16", report: "ok", finishedAt: w.env.clock.now() });
    // hopkins restarts 20:58 → 21:10, inside the grace: 9pm runs late.
    w.env.clock.set(new Date(ist("2026-12-04T21:10")).toISOString());
    book.tick(w.env.clock.now());
    expect(w.runs(r.series.id).map((t) => fmt(t.series!.at))).toEqual(["2026-12-04 16:00", "2026-12-04 21:00"]);
  });
});
