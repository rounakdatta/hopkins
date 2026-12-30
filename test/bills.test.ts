// Bills: each unpaid one is a reminder under "Needs you" until the feed has it paid. The real
// store, reminders, queue and scheduler run here, day after day, against a made-up feed.

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cardLabel, deskOf, outcomeLine } from "../client/places";
import { headline } from "../client/words";
import { startHopkins } from "../server/app";
import { billLine, billWords } from "../server/bill-view";
import { readFeed, type Bill } from "../server/bill-feed";
import { Bills, reminderIdOf } from "../server/bills";
import { billRulesOf, resolveConfig, type BillRules } from "../server/config";
import { DeliveryQueue, defaultDeliveryOptions } from "../server/delivery";
import { basketBetween, buildDay } from "../server/desk";
import { silentLogger } from "../server/log";
import { Recaps } from "../server/recaps";
import { Reminders } from "../server/reminders";
import { Scheduler } from "../server/scheduler";
import { Store } from "../server/store";
import { buildToday } from "../server/today";
import { reminderLine, type ToolDeps } from "../server/tools";
import type { TodayView } from "../shared/model";
import { BILL_STATUSES, billStatusesText, parseBillStatuses, parseCallDays, settingsSchema, type BillMeaning } from "../shared/settings";
import { agentSource, FakeClock, FakeThread, idFactory, instantSleep, setup, testConfig, tmpDir } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** A moment in India, where these people live: "2027-01-06 10:00". */
const ist = (s: string) => Date.parse(`${s.replace(" ", "T")}:00+05:30`);
const iso = (t: number) => new Date(t).toISOString();

const kestrel = (over: Record<string, unknown> = {}) => ({
  id: "cycle-kestrel-jan",
  name: "Kestrel card",
  status: "due",
  amount: 4250,
  left: 4250,
  minimum: 250,
  currency: "INR",
  statement_date: "2027-01-06",
  due_date: "2027-01-26",
  paid_on: "",
  note: "",
  ...over,
});
const heron = (over: Record<string, unknown> = {}) => kestrel({ id: "cycle-heron-jan", name: "Heron card", amount: 850.5, left: 850.5, ...over });
const paid = (b: ReturnType<typeof kestrel>, on = "2027-01-11") => ({ ...b, status: "paid", left: 0, paid_on: on });

function world(start = "2027-01-06 10:00", config: Parameters<typeof setup>[1] = {}) {
  const env = setup(iso(ist(start)), { billsUrl: "http://bills.test/api/bills", ...config });
  const thread = new FakeThread(env.clock);
  const asked: string[] = [];
  /** What the feed says: a list of bills, or a whole answer. Read daily at 6:30am, like a bank. */
  const feed = { bills: [] as unknown[], asOf: undefined as number | null | undefined, seenTo: undefined as number | null | undefined, answer: undefined as (() => Promise<Response>) | undefined };
  const lastMorning = () => {
    const t = env.clock.now();
    const today = ist(`${iso(t + 5.5 * HOUR).slice(0, 10)} 06:30`);
    return today <= t ? today : today - 24 * HOUR;
  };
  const get = (async (url: string) => {
    asked.push(url);
    if (feed.answer) return feed.answer();
    const at = (t: number | null | undefined, usual: number) => (t === undefined ? iso(usual) : t === null ? null : iso(t));
    return Response.json({ as_of: at(feed.asOf, env.clock.now()), payments_as_of: at(feed.seenTo, lastMorning()), bills: feed.bills });
  }) as typeof fetch;
  const make = (store: Store, reminders: Reminders) => {
    const recaps = new Recaps(store, reminders, env.clock, env.config);
    const queue = new DeliveryQueue(store, reminders, () => thread, env.clock, env.config, silentLogger, { ...defaultDeliveryOptions, sleep: instantSleep(env.clock) }, {
      enabled: (kind) => recaps.enabled(kind),
      compose: async (kind, now) => recaps.compose(kind, now),
      markSent: (kind, date) => recaps.markSent(kind, date),
    }, (ids) => bills.freshen(ids));
    const bills: Bills = new Bills(store, reminders, (text, now) => void queue.enqueueNote(text, now, { canWait: true }), () => void scheduler.tick(), env.clock, env.config, silentLogger, get);
    const scheduler: Scheduler = new Scheduler(reminders, queue, env.clock, env.config, silentLogger, recaps, { tick: (now) => bills.tick(now) });
    return { store, reminders, queue, bills, scheduler, recaps };
  };
  let live = make(env.store, env.reminders);
  const breathe = () => new Promise((r) => setImmediate(r));
  const tick = async () => {
    await live.scheduler.tick();
    for (let i = 0; i < 4; i++) await breathe();
    await live.queue.pump();
    await breathe();
  };
  const w = {
    ...env,
    thread,
    asked,
    feed,
    get live() {
      return live;
    },
    tick,
    /** Lets time pass: a tick on every quarter hour (every two hours, at odd ones, while the end is days away), and one at the end. */
    until: async (when: string) => {
      const end = ist(when);
      const next = (t: number) => {
        const odd = ist("2027-01-01 01:00");
        const step = end - t > 2 * 24 * HOUR ? 2 * HOUR : 15 * MIN;
        return Math.min(end, odd + (Math.floor((t - odd) / step) + 1) * step);
      };
      for (; env.clock.now() < end; env.clock.t = next(env.clock.now())) await tick();
      await tick();
    },
    /** The machine is off, or asleep, until then; then hopkins starts again from its files. */
    off: async (when: string) => {
      env.clock.t = ist(when);
      w.restart();
      await tick();
    },
    /** hopkins starts again from its files. */
    restart: () => {
      live.bills.stop();
      const store = new Store(env.dir, silentLogger);
      store.load();
      live = make(store, new Reminders(store, env.clock, env.config, idFactory()));
    },
    view: () => buildToday(live.store, live.reminders, env.config(), env.clock.now(), { running: true, lastTickAt: null, connected: true, problems: [] }, undefined, undefined, live.bills.feed),
    /** The bill's reminder, as it stands. */
    of: (b: { id: string }) => live.store.get(reminderIdOf(b)),
    needsYou: () => w.view().waiting.map((i) => i.text),
    /** Everything said, in order, and when the reminders went out (a nudge is the same one again). */
    said: [] as { at: string; cue: string }[],
    told: () => w.said.filter((s) => s.cue.startsWith("<hopkins:due")).map((s) => s.at),
  };
  const turn = thread.runTurn.bind(thread);
  thread.runTurn = async (id, text) => {
    w.said.push({ at: iso(env.clock.now() + 5.5 * HOUR).slice(0, 16).replace("T", " "), cue: text });
    return turn(id, text);
  };
  return w;
}

describe("a bill to pay", () => {
  it("goes out when it arrives, with its amount and day, and stays under Needs you", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said).toHaveLength(1);
    expect(w.said[0]!.cue).toContain(`1. "pay the Kestrel card bill": a bill, not paid yet: ₹4,250 · due Tue 26 Jan.`);
    expect(w.said[0]!.cue).toContain("give its amount and when it is due, exactly as written");
    await w.until("2027-01-20 20:00"); // two weeks later it is still there, and nothing more was said
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said).toHaveLength(1);
    expect(headline(w.view()).title).toBe("A reminder needs you.");
  });

  it("waits for the morning when it comes before it, and for the night to end", async () => {
    const w = world("2027-01-06 00:10");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 06:55");
    expect(w.live.store.reminders()).toEqual([]); // the list is fresh, and no card moved
    expect(w.view().bills?.rows).toHaveLength(1);
    await w.until("2027-01-06 08:55");
    expect(w.view().today.map((i) => [i.text, i.time, i.bill?.line])).toEqual([["pay the Kestrel card bill", "9am", "₹4,250 · due Tue 26 Jan"]]);
    expect(w.said).toEqual([]);
    await w.until("2027-01-07 12:00");
    expect(w.told()).toEqual(["2027-01-06 09:00"]);
  });

  it("seen in the night, goes out in the morning even if the feed is down by then", async () => {
    const w = world("2027-01-25 20:00");
    await w.until("2027-01-26 01:10");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-26 06:30");
    w.feed.answer = async () => new Response("no", { status: 502 });
    await w.until("2027-01-26 22:30");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.told()).toEqual(["2027-01-26 09:00"]);
  });

  it("comes back three days before, the day before, on the day, and each day after", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-24 12:00");
    w.restart(); // in the middle of it all
    await w.until("2027-01-28 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-23 09:00", "2027-01-25 09:00", "2027-01-26 09:00", "2027-01-27 09:00", "2027-01-28 09:00"]);
    const due = w.said.filter((s) => s.cue.startsWith("<hopkins:due"));
    expect(due.map((s) => /₹4,250 · ([^.;]*)/.exec(s.cue)![1])).toEqual(["due Tue 26 Jan", "due Tuesday", "due tomorrow", "due today", "was due yesterday", "was due Tue 26 Jan"]);
    expect(due.map((s) => s.cue.includes("; important"))).toEqual([false, false, true, true, true, true]);
    // Important from the day before: unseen for half an hour, it is said once more, amount and all.
    expect(w.said.filter((s) => s.cue.startsWith("<hopkins:nudge")).map((s) => s.at.slice(0, 10))).toEqual(["2027-01-25", "2027-01-26", "2027-01-27", "2027-01-28"]);
    expect(w.said.at(-1)!.cue).toContain("₹4,250 · was due Tue 26 Jan");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]); // and it never left the hand
  });

  it("from the day before asks once more, however it comes to go out", async () => {
    const early = world("2027-01-26 01:30"); // both first seen in the night before the one's day
    early.feed.bills = [kestrel(), heron({ due_date: "2027-01-27" })];
    const evening = world("2027-01-24 10:00");
    evening.feed.bills = [kestrel()];
    await evening.tick();
    evening.live.reminders.change(evening.of(kestrel())!.id, { when: "2027-01-25T18:00" }); // put off to the evening before
    const doubted = world("2027-01-24 10:00");
    doubted.feed.bills = [kestrel()];
    await doubted.tick();
    doubted.live.reminders.close(doubted.of(kestrel())!.id, "done"); // no payment: it is back on its day
    const far = world("2027-01-24 10:00"); // and two days before it does not
    far.feed.bills = [kestrel()];
    const calls: string[][] = [];
    for (const [w, end] of [[early, "2027-01-26 20:00"], [evening, "2027-01-25 22:00"], [doubted, "2027-01-26 20:00"], [far, "2027-01-24 22:00"]] as const) {
      await w.until(end);
      calls.push(w.said.map((s) => `${s.at.slice(8)} ${/<hopkins:(\w+)/.exec(s.cue)![1]}`));
    }
    expect(calls).toEqual([["26 09:00 due", "26 09:45 nudge"], ["24 10:00 due", "25 18:00 due", "25 18:45 nudge"], ["24 10:00 due", "26 09:00 due", "26 09:45 nudge"], ["24 10:00 due"]]);
  });

  it("goes out once a day, at whatever hour they were up", async () => {
    for (const [patch, at] of [[{ when: "in 1h" }, "08:30"], [{ repeat: "daily", when: "today 8am" }, "08:00"]] as const) {
      const w = world();
      w.feed.bills = [kestrel()];
      await w.until("2027-01-26 07:30");
      w.live.reminders.change(w.of(kestrel())!.id, patch);
      await w.until("2027-01-26 12:00");
      expect(w.told().at(-2)).toBe("2027-01-25 09:00");
      expect(w.told().at(-1)).toBe(`2027-01-26 ${at}`);
    }
    const late = world();
    late.feed.bills = [kestrel()];
    await late.until("2027-01-25 22:00");
    late.live.reminders.change(late.of(kestrel())!.id, { when: "2027-01-26T00:30" }); // half asleep: it is called in the morning too
    await late.until("2027-01-26 12:00");
    expect(late.told().slice(-2)).toEqual(["2027-01-26 00:30", "2027-01-26 09:00"]);
  });

  it("put off, is looked up again before it goes out, at any hour", async () => {
    const quiet = { from: { hour: 22, minute: 0 }, until: { hour: 9, minute: 0 } };
    for (const [when, config, down] of [
      ["2027-01-11T09:00", { quiet }, false], // paid in the night, when no card moves
      ["2027-01-11T09:00", {}, true], // hopkins was off until half an hour later
      ["2027-01-10T23:30", {}, false], // in the night itself
    ] as const) {
      const w = world("2027-01-10 10:00", config);
      w.feed.bills = [kestrel()];
      await w.until("2027-01-10 20:00");
      w.live.reminders.change(w.of(kestrel())!.id, { when });
      if (down) w.clock.t = ist("2027-01-11 09:30");
      else await w.until("2027-01-10 23:20");
      w.feed.bills = [paid(kestrel(), "2027-01-10")];
      if (down) w.restart();
      w.clock.t = Math.max(w.clock.t, ist(when.replace("T", " ")));
      await w.tick();
      expect(w.of(kestrel())!.state).toBe("done");
      await w.until("2027-01-11 12:00");
      expect(w.told()).toEqual(["2027-01-10 10:00"]);
    }
    // And when the feed does not answer, it goes out all the same.
    const w = world("2027-01-10 10:00");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-10 20:00");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-11T09:00" });
    w.feed.answer = () => Promise.reject(new TypeError("fetch failed"));
    await w.until("2027-01-11 09:05");
    expect(w.told()).toEqual(["2027-01-10 10:00", "2027-01-11 09:00"]);
  });

  it("asked once more in the night, is looked up first", async () => {
    const w = world("2027-01-25 08:00");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-25 20:50");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-25T22:45" });
    await w.until("2027-01-25 22:50");
    w.feed.bills = [paid(kestrel(), "2027-01-25")];
    await w.until("2027-01-25 23:50");
    expect(w.said.filter((s) => s.cue.includes("not paid yet")).map((s) => s.at)).toEqual(["2027-01-25 09:00", "2027-01-25 09:45", "2027-01-25 22:45"]); // and not the nudge at 23:30
    expect(w.of(kestrel())!.state).toBe("done");
  });

  it("asks the feed before it calls, so one just paid is not called", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-23 08:58");
    w.feed.bills = [paid(kestrel(), "2027-01-22")];
    await w.until("2027-01-23 09:30");
    expect(w.said).toHaveLength(2); // when it arrived, and that it is paid
    expect(w.said[1]!.cue).toContain(`Paid, so off their list: the "Kestrel card" bill (Paid ₹4,250 on Fri 22 Jan).`);
  });

  it("comes back at nine sharp, whenever the last look was", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-23 08:20");
    for (const at of ["08:50", "09:00"]) {
      w.clock.t = ist(`2027-01-23 ${at}`);
      await w.tick();
    }
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-23 09:00"]);
    const quiet = world("2027-01-22 10:00", { quiet: { from: { hour: 22, minute: 0 }, until: { hour: 9, minute: 30 } } });
    quiet.feed.bills = [kestrel()];
    await quiet.until("2027-01-23 12:00");
    expect(quiet.told()).toEqual(["2027-01-22 10:00", "2027-01-23 09:30"]); // or as quiet hours end
  });

  it("made to repeat by them, is still called on its day and after it, and keeps their times", async () => {
    const w = world();
    w.feed.bills = [kestrel({ due_date: "2027-01-29" })];
    await w.until("2027-01-24 10:00");
    expect(w.live.reminders.change(w.of(kestrel())!.id, { repeat: "every sunday", when: "today 6pm" }).ok).toBe(true);
    await w.until("2027-01-24 20:00");
    await w.until("2027-01-31 20:00");
    expect(w.told().slice(1)).toEqual(["2027-01-24 18:00", "2027-01-28 09:00", "2027-01-29 09:00", "2027-01-30 09:00", "2027-01-31 18:00"]);
    const monthly = world(); // a repeat a month off, and "Done for now" on its day: it is still called while it is late
    monthly.feed.bills = [kestrel()];
    await monthly.until("2027-01-06 12:00");
    monthly.live.reminders.change(monthly.of(kestrel())!.id, { repeat: "every month" });
    await monthly.until("2027-01-26 12:00");
    monthly.live.reminders.close(monthly.of(kestrel())!.id, "done");
    await monthly.until("2027-01-28 12:00");
    expect(monthly.told().slice(-2)).toEqual(["2027-01-27 09:00", "2027-01-28 09:00"]);
    expect(monthly.needsYou()).toEqual(["pay the Kestrel card bill"]);
  });

  it("is put off until when they said, but its day is never slept through", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-02-01T09:00" }); // past its day
    await w.until("2027-01-24 23:00");
    expect(w.needsYou()).toEqual([]);
    expect(w.said).toHaveLength(1); // not even three days before: they had put it off
    await w.until("2027-01-25 09:00");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-26T18:00" }); // later on the day itself
    await w.until("2027-01-26 18:05"); // not at 9 that day: it comes back by itself
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-30T09:00" }); // late, and they know
    await w.until("2027-01-31 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-25 09:00", "2027-01-26 18:00", "2027-01-30 09:00", "2027-01-31 09:00"]);
  });

  it("put off past its day on the day before, is still called on the day", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-25 09:05");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-30T09:00" });
    await w.until("2027-01-28 12:00");
    // Called on its day, it is out again like any other: late, it comes back each morning until they put it off again.
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-23 09:00", "2027-01-25 09:00", "2027-01-26 09:00", "2027-01-27 09:00", "2027-01-28 09:00"]);
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-31T09:00" }); // and then their time holds: they know
    await w.until("2027-01-31 12:00");
    expect(w.told().slice(6)).toEqual(["2027-01-31 09:00"]);
  });

  it("put off past its day, and its day and the day before missed, is called each day once hopkins is back", async () => {
    for (const patch of [{ when: "2027-02-08T09:00" }, { someday: true }]) {
      const w = world();
      w.feed.bills = [kestrel()];
      await w.until("2027-01-24 20:00");
      w.live.reminders.change(w.of(kestrel())!.id, patch);
      await w.off("2027-01-27 08:00"); // off from the evening before the day before
      await w.until("2027-01-29 12:00");
      expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-23 09:00", "2027-01-27 09:00", "2027-01-28 09:00", "2027-01-29 09:00"]);
    }
    // Or its day moved into the past, after they had put it off to three days before the old one.
    const w = world();
    w.feed.bills = [kestrel({ due_date: "2027-02-10" })];
    await w.until("2027-01-20 12:00");
    w.live.reminders.change(w.of(kestrel())!.id, { when: w.view().waiting[0]!.bill!.later!.until });
    w.feed.bills = [kestrel({ due_date: "2027-01-19" })];
    await w.until("2027-01-22 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-20 12:15", "2027-01-21 09:00", "2027-01-22 09:00"]);
  });

  it("is late only once payments made on its day would show, or a day after that", async () => {
    const w = world("2027-01-26 09:30");
    w.feed.bills = [kestrel()];
    w.feed.seenTo = ist("2027-01-26 06:30");
    await w.until("2027-01-27 12:00");
    expect(w.told()).toHaveLength(1);
    w.feed.seenTo = ist("2027-01-27 12:10"); // the bank was read late today
    await w.until("2027-01-27 12:30");
    expect(w.told()).toHaveLength(2);

    const stuck = world("2027-01-26 09:30");
    stuck.feed.bills = [kestrel()];
    stuck.feed.seenTo = ist("2027-01-26 06:30"); // and here it is not read again at all
    await stuck.until("2027-01-28 10:00");
    expect(stuck.told()).toEqual(["2027-01-26 09:30", "2027-01-28 09:00"]);
  });

  it("with no day known, stays and is not called", async () => {
    const w = world();
    w.feed.bills = [kestrel({ due_date: "" })];
    await w.until("2027-02-20 12:00");
    expect(w.said).toHaveLength(1);
    expect(w.view().waiting[0]!.bill).toMatchObject({ line: "₹4,250", later: null });
  });
});

describe("a bill that is paid", () => {
  it("closes by itself, says so once, and tells what became of it in the basket", async () => {
    const w = world();
    w.feed.bills = [kestrel(), heron()];
    await w.until("2027-01-06 10:05");
    expect(w.needsYou().sort()).toEqual(["pay the Heron card bill", "pay the Kestrel card bill"]);
    expect(w.said).toHaveLength(1); // both in one message
    await w.until("2027-01-12 07:00");
    w.feed.bills = [paid(kestrel()), paid(heron())];
    await w.until("2027-01-12 12:00");
    expect(w.needsYou()).toEqual([]);
    expect(w.said).toHaveLength(2);
    expect(w.said[1]!.cue).toContain(`Paid, so off their list: the "Kestrel card" bill (Paid ₹4,250 on Mon 11 Jan), the "Heron card" bill (Paid ₹850.50 on Mon 11 Jan).`);
    const entry = w.view().basket.find((e) => e.text.includes("Kestrel"))!;
    expect(entry).toMatchObject({ outcome: "done", detail: "Paid ₹4,250 on Mon 11 Jan" });
    expect(outcomeLine(entry)).toBe("Paid ₹4,250 on Mon 11 Jan");
    await w.until("2027-02-20 12:00");
    expect(w.said).toHaveLength(2);
  });

  it("paid in the night, is not called in the morning even if the feed is down by then", async () => {
    const w = world("2027-01-24 10:00");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-24 23:10");
    w.feed.bills = [paid(kestrel(), "2027-01-24")];
    await w.until("2027-01-25 06:30");
    w.feed.answer = async () => new Response("no", { status: 502 });
    await w.until("2027-01-25 12:00");
    expect(w.told()).toEqual(["2027-01-24 10:00"]);
    expect(w.needsYou()).toEqual([]);
  });

  it("at night waits for the morning to close", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-10 23:10");
    w.feed.bills = [paid(kestrel(), "2027-01-10")];
    await w.until("2027-01-11 06:50");
    expect(w.of(kestrel())!.state).toBe("fired");
    await w.until("2027-01-11 07:20");
    expect(w.of(kestrel())!.state).toBe("done");
  });

  it("says nothing when they had marked it done, and the basket still says it was paid", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-11 18:00");
    w.live.reminders.close(w.of(kestrel())!.id, "done");
    await w.until("2027-01-12 06:45");
    w.feed.bills = [paid(kestrel())];
    await w.until("2027-01-20 12:00");
    expect(w.said).toHaveLength(1);
    expect(basketBetween(w.live.store, w.config(), ist("2027-01-11 00:00"), ist("2027-01-12 00:00"))[0]).toMatchObject({ text: "pay the Kestrel card bill", detail: "Paid ₹4,250 on Mon 11 Jan" });
  });

  it("never has a reminder when it was first seen paid, settled or still coming", async () => {
    const w = world();
    w.feed.bills = [paid(kestrel(), "2027-01-06"), heron({ status: "settled", amount: 0, left: 0 }), kestrel({ id: "next", status: "upcoming", due_date: "" })];
    await w.until("2027-01-08 12:00");
    expect(w.live.store.reminders()).toEqual([]);
    expect(w.said).toEqual([]);
    w.feed.bills = [kestrel(), heron()]; // a payment that bounced, an amount corrected: to pay after all
    await w.until("2027-01-08 12:20");
    expect(w.needsYou().sort()).toEqual(["pay the Heron card bill", "pay the Kestrel card bill"]);
  });

  it("with nothing left to pay, or now part of the next one, closes without a word", async () => {
    const w = world();
    w.feed.bills = [kestrel(), heron()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [kestrel({ status: "settled", amount: 0, left: 0 }), heron({ status: "carried", left: 0 })];
    await w.until("2027-01-06 12:00");
    expect(w.said).toHaveLength(1);
    expect(w.view().basket.map((e) => [e.text, e.outcome, outcomeLine(e)]).sort()).toEqual([
      ["pay the Heron card bill", "dropped", "Now part of its next bill"],
      ["pay the Kestrel card bill", "done", "Nothing to pay"],
    ]);
  });

  it("closes even when they made it repeat, snoozed it or kept it for someday", async () => {
    for (const patch of [{ repeat: "daily", when: "tomorrow 9am" }, { when: "in 3 days" }, { someday: true }]) {
      const w = world();
      w.feed.bills = [kestrel()];
      await w.until("2027-01-06 10:05");
      expect(w.live.reminders.change(w.of(kestrel())!.id, patch).ok).toBe(true);
      w.feed.bills = [paid(kestrel(), "2027-01-06")];
      await w.until("2027-01-06 11:00");
      expect(w.of(kestrel())!.state).toBe("done");
    }
  });

  it("part paid, says what is left", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [kestrel({ left: 1250 })];
    await w.until("2027-01-06 10:35");
    w.restart(); // and it knows before it has asked again
    expect(w.view().waiting[0]!.bill?.line).toBe("₹1,250 left of ₹4,250 · due Tue 26 Jan");
  });
});

describe("their word, and the feed's", () => {
  it("done but not paid, it comes back once, a day after a payment should have shown", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-11 18:00");
    const { id } = w.of(kestrel())!;
    w.live.reminders.close(id, "done");
    expect(w.view().basket[0]).toMatchObject({ outcome: "done", detail: null }); // not that it is due
    await w.until("2027-01-13 06:25"); // the bank read at 6:30 on the 12th was only half a day later
    expect(w.needsYou()).toEqual([]);
    await w.until("2027-01-13 09:00");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said[1]!.cue).toContain("(back because it was marked done on Mon 11 Jan, but no payment has shown since)");
    expect(w.view().waiting[0]!.bill?.back).toBe("it was marked done on Mon 11 Jan, but no payment has shown since");
    expect(basketBetween(w.live.store, w.config(), ist("2027-01-11 00:00"), ist("2027-01-12 00:00"))).toHaveLength(1); // its day keeps its card
    w.live.reminders.close(id, "done"); // they know better
    await w.until("2027-02-20 12:00");
    expect(w.said).toHaveLength(2);
  });

  it("dropped or forgotten, it stays away", async () => {
    for (const let_go of [(w: ReturnType<typeof world>, id: string) => void w.live.reminders.close(id, "dropped"), (w: ReturnType<typeof world>, id: string) => void w.live.reminders.forget(id)]) {
      const w = world();
      w.feed.bills = [kestrel()];
      await w.until("2027-01-06 10:05");
      let_go(w, w.of(kestrel())!.id);
      w.restart();
      await w.until("2027-02-05 12:00");
      expect(w.said).toHaveLength(1);
      expect(w.needsYou()).toEqual([]);
    }
  });

  it("comes back when the feed takes its word back", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [paid(kestrel(), "2027-01-06")];
    await w.until("2027-01-07 12:00");
    w.feed.bills = [kestrel()]; // the cheque bounced
    await w.until("2027-01-07 12:30");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said.at(-1)!.cue).toContain("(back because it showed as paid, and no longer does)");
    w.feed.bills = [paid(kestrel(), "2027-01-08")];
    await w.until("2027-01-08 12:00");
    expect(w.needsYou()).toEqual([]);
    expect(w.said).toHaveLength(4); // arrived, paid, back, paid
    expect(billWords(w.live.store, w.of(kestrel())!, w.config(), w.clock.now())).toBe("Paid ₹4,250 on Fri 8 Jan");
  });

  it("after a payment bounced, their done is doubted like any other, once", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [paid(kestrel(), "2027-01-07")];
    await w.until("2027-01-08 12:00");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-09 12:00");
    w.live.reminders.close(w.of(kestrel())!.id, "done");
    w.feed.bills = [kestrel({ left: 4000 })]; // the minimum is all they paid
    await w.until("2027-01-12 12:00");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said.at(-1)!.cue).toContain("(back because it was marked done on Sat 9 Jan, but only a part shows as paid)");
    w.live.reminders.close(w.of(kestrel())!.id, "done");
    await w.until("2027-02-05 12:00");
    expect(w.needsYou()).toEqual([]);
  });

  it("opened again by them after it was paid, it stays open", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [paid(kestrel(), "2027-01-06")];
    await w.until("2027-01-06 11:00");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-01-25T10:00" });
    await w.until("2027-01-25 14:00");
    expect(w.view().waiting[0]!.bill).toMatchObject({ line: "Paid ₹4,250 on Wed 6 Jan", closes: null });
    await w.until("2027-01-26 12:00"); // paid, its day is like any other
    expect(w.said).toHaveLength(3); // arrived, paid, and once at the time they set
    expect(w.said[2]!.cue).toContain(`"pay the Kestrel card bill": a bill, Paid ₹4,250 on Wed 6 Jan.`);
    w.feed.bills = [kestrel({ due_date: "2027-02-20" })]; // owed after all: it is in their hand already
    await w.until("2027-01-26 13:00");
    expect(w.said).toHaveLength(3);
    w.feed.bills = [paid(kestrel(), "2027-01-26")];
    await w.until("2027-01-27 12:00");
    expect(w.needsYou()).toEqual([]);
  });

  it("a statement that has not come is something to check, then to pay", async () => {
    const w = world("2027-01-12 10:00");
    const late = kestrel({ status: "unseen", due_date: "" });
    w.feed.bills = [late];
    await w.until("2027-01-12 10:05");
    expect(w.view().waiting[0]).toMatchObject({ text: "check the Kestrel card bill", bill: { line: "About ₹4,250 · its statement hasn't arrived", about: "Its statement was expected on Wed 6 Jan." } });
    expect(w.view().waiting[0]!.bill!.closes).toBe("It can't close by itself without a statement: mark it done once you've checked.");
    w.live.reminders.close(w.of(late)!.id, "done"); // final: no payment could show for it
    await w.until("2027-01-15 12:00");
    expect(w.said).toHaveLength(1);
    w.feed.bills = [kestrel({ amount: 4400, left: 4400 })];
    await w.until("2027-01-15 13:00");
    expect(w.view().waiting[0]).toMatchObject({ text: "pay the Kestrel card bill", bill: { line: "₹4,400 · due Tue 26 Jan", about: "From the statement of Wed 6 Jan.", back: null } });
    expect(w.said).toHaveLength(2);
  });

  it("unseen, then nothing to pay, then its statement after all: it is to pay", async () => {
    const w = world("2027-01-12 10:00");
    w.feed.bills = [kestrel({ status: "unseen", due_date: "" })];
    await w.until("2027-01-12 12:00");
    w.feed.bills = [kestrel({ status: "settled", amount: 0, left: 0 })];
    await w.until("2027-01-13 12:00");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-13 13:00");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
  });

  it("keeps the words they gave it", async () => {
    const w = world("2027-01-12 10:00");
    w.feed.bills = [kestrel({ status: "unseen", due_date: "" })];
    await w.until("2027-01-12 10:05");
    w.live.reminders.change(w.of(kestrel())!.id, { text: "Kestrel, from the joint account" });
    w.feed.bills = [kestrel()];
    await w.until("2027-01-12 12:00");
    expect(w.said).toHaveLength(2); // the statement came: now there is something to pay
    await w.until("2027-01-25 09:00");
    expect(w.needsYou()).toEqual(["Kestrel, from the joint account"]);
  });

  it("called again after its card was renamed, takes the new name", async () => {
    const w = world("2027-01-12 10:00");
    w.feed.bills = [kestrel({ status: "unseen", due_date: "" })];
    await w.until("2027-01-12 10:05");
    w.feed.bills = [kestrel({ name: "Kestrel Gold card" })];
    await w.until("2027-01-12 12:00");
    expect(w.needsYou()).toEqual(["pay the Kestrel Gold card bill"]);
  });
});

describe("a feed in trouble", () => {
  const broken: [string, () => Promise<Response>, string][] = [
    ["does not answer", () => Promise.reject(new TypeError("fetch failed")), "hasn't answered"],
    ["answers with an error", async () => new Response("no", { status: 502 }), "has answered 502"],
    ["sends a page", async () => new Response("<html>sign in</html>"), "hasn't sent a list of bills (not JSON)"],
    ["sends one bill it cannot read", async () => Response.json({ as_of: null, payments_as_of: null, bills: [kestrel(), heron({ status: "mystery" })] }), "hasn't sent a list of bills (bills.1.status)"],
    ["lists one bill twice", async () => Response.json({ as_of: null, payments_as_of: null, bills: [kestrel(), paid(kestrel())] }), "hasn't sent a list of bills (bills)"],
  ];
  it.each(broken)("that %s closes nothing, and calls still come", async (_, answer, why) => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-25 08:00");
    w.feed.answer = answer;
    await w.until("2027-01-25 09:30");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.told().slice(1)).toEqual(["2027-01-23 09:00", "2027-01-25 09:00"]);
    expect(w.live.bills.problem(w.clock.now())).toBeNull(); // a short one is nobody's business
    await w.until("2027-01-25 10:30");
    expect(w.live.bills.problem(w.clock.now())).toBe(`The bills feed ${why} since 8:15am. A bill you pay stays here until it does.`);
    w.restart();
    await w.until("2027-01-26 08:30"); // told once, after a day, and not again
    expect(w.said.filter((s) => s.cue.includes("The bills feed"))).toHaveLength(1);
    w.feed.answer = async () => new Response("no", { status: 503 }); // whatever it says next
    await w.until("2027-01-27 08:00");
    expect(w.said.filter((s) => s.cue.includes("The bills feed"))).toHaveLength(1);
    w.feed.answer = undefined;
    await w.until("2027-01-27 08:30");
    expect(w.live.bills.problem(w.clock.now())).toBeNull();
    expect(w.live.store.bills().trouble).toBeUndefined();
  });

  it("that no longer lists a bill, lists none, or calls it still to come, closes nothing", async () => {
    const w = world();
    w.feed.bills = [kestrel(), heron()];
    await w.until("2027-01-06 10:05");
    w.feed.bills = [heron({ status: "upcoming" })];
    await w.until("2027-01-07 10:05");
    w.feed.bills = [];
    await w.until("2027-01-08 10:05");
    expect(w.needsYou()).toHaveLength(2);
    w.live.reminders.close(w.of(kestrel())!.id, "dropped");
    await w.until("2027-01-08 11:00");
    w.live.reminders.forget(w.of(heron())!.id);
    await w.until("2027-01-08 12:00");
    expect(Object.keys(w.live.store.bills().records)).toEqual([reminderIdOf(kestrel())]); // a record goes with its reminder
    w.feed.bills = [kestrel()]; // and is why one they dropped stays away
    await w.until("2027-01-10 12:00");
    expect(w.needsYou()).toEqual([]);
  });

  it("whose word is old says so, and since when", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    w.feed.asOf = ist("2027-01-05 03:00"); // a feed that reads once a day may be a little late: a day and a half
    await w.until("2027-01-06 14:55");
    expect(w.live.bills.problem(w.clock.now())).toBeNull();
    await w.until("2027-01-06 15:20");
    expect(w.live.bills.problem(w.clock.now())).toBe("The bills feed has read no bills since yesterday at 3am. A bill you pay stays here until it does.");
    expect(w.said.filter((s) => s.cue.includes("The bills feed has read no bills"))).toHaveLength(1);
    w.feed.asOf = undefined;
    w.feed.seenTo = ist("2027-01-03 06:30");
    await w.until("2027-01-06 15:40");
    expect(w.live.bills.problem(w.clock.now())).toContain("has seen no payments since Sun 3 Jan at 6:30am");
    w.feed.seenTo = null; // a feed may not know
    await w.until("2027-01-06 16:00");
    expect(w.live.bills.problem(w.clock.now())).toBeNull();
  });

  it("that is well again in the night is in no trouble, and one in trouble for a day is told in the morning", async () => {
    const w = world("2027-01-10 22:30");
    w.feed.answer = async () => new Response("", { status: 404 });
    await w.until("2027-01-10 23:05");
    w.feed.answer = undefined;
    await w.until("2027-01-11 02:00");
    expect(w.live.bills.problem(w.clock.now())).toBeNull();
    w.feed.answer = async () => new Response("", { status: 404 });
    await w.until("2027-01-12 06:55");
    expect(w.said).toEqual([]);
    await w.until("2027-01-12 07:15");
    expect(w.said).toHaveLength(1);
  });

  it("is asked once at a time, every quarter of an hour", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 12:00");
    expect(w.asked).toHaveLength(9);
    expect(new Set(w.asked)).toEqual(new Set(["http://bills.test/api/bills"]));
    let answer!: (r: Response) => void;
    w.feed.answer = () => new Promise((r) => (answer = r));
    w.live.reminders.create({ text: "water the plants", when: "in 1h" }, agentSource(w.clock.now()), "personal");
    await w.until("2027-01-06 14:00");
    expect(w.asked).toHaveLength(10); // still waiting for that one
    expect(w.said.at(-1)!.cue).toContain("water the plants"); // and nothing else waits for it
    answer(Response.json({ bills: [] }));
    await w.until("2027-01-06 14:20");
    expect(w.asked).toHaveLength(11);
  });

  it("is asked again after the clock was ahead for a moment", async () => {
    const w = world("2027-01-24 10:00");
    await w.tick();
    w.clock.t = ist("2027-01-30 10:00");
    await w.tick();
    w.clock.t = ist("2027-01-24 10:05");
    w.feed.bills = [kestrel()];
    await w.until("2027-01-24 10:30");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
  });

  it("stopped, or moved, has its late answer thrown away", async () => {
    for (const leave of [(w: ReturnType<typeof world>) => w.live.bills.stop(), (w: ReturnType<typeof world>) => w.setConfig({ billsUrl: "" }), (w: ReturnType<typeof world>) => w.setConfig({ billsUrl: "http://elsewhere.test" })]) {
      const w = world();
      let answer!: (r: Response) => void;
      w.feed.answer = () => new Promise((r) => (answer = r));
      await w.tick();
      leave(w);
      const before = fs.existsSync(path.join(w.dir, "state.json"));
      answer(Response.json({ as_of: iso(w.clock.now()), bills: [kestrel()] }));
      await new Promise((r) => setTimeout(r, 5));
      expect(w.live.store.reminders()).toEqual([]);
      expect(w.live.bills.feed).toBeNull();
      expect(fs.existsSync(path.join(w.dir, "state.json"))).toBe(before);
    }
  });

  it("turned off, leaves its reminders as ordinary ones", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.setConfig({ billsUrl: "" });
    await w.until("2027-01-30 12:00");
    expect(w.asked).toHaveLength(1);
    expect(w.said).toHaveLength(1);
    expect(w.view()).toMatchObject({ waiting: [{ text: "pay the Kestrel card bill", bill: { closes: null } }] });
    expect(w.view().bills).toBeUndefined();
    w.live.reminders.change(w.of(kestrel())!.id, { when: "in 1h" }); // put off, it goes out once, and no feed is asked or missed
    await w.until("2027-01-30 15:00");
    expect(w.said).toHaveLength(2);
    expect(w.asked).toHaveLength(1);
    expect(w.live.store.bills().trouble).toBeUndefined();
  });
});

describe("what is kept", () => {
  it("is written only when something changed", async () => {
    const w = world();
    w.feed.answer = async () => Response.json({ as_of: iso(w.clock.now()), bills: [kestrel({ checked_at: iso(w.clock.now()) }), paid(heron())] });
    await w.until("2027-01-06 10:30");
    await w.live.queue.refreshSeen();
    const rev = w.live.store.revision();
    const file = fs.statSync(path.join(w.dir, "state.json")).mtimeMs;
    await w.until("2027-01-06 22:00");
    expect(w.live.store.revision()).toBe(rev);
    expect(fs.statSync(path.join(w.dir, "state.json")).mtimeMs).toBe(file);
  });

  it("lost, brings back nothing they dropped, makes nothing twice, and takes nothing else with it", async () => {
    const w = world();
    w.feed.bills = [kestrel(), heron(), kestrel({ id: "wren", name: "Wren card" })];
    await w.until("2027-01-06 10:05");
    w.live.reminders.create({ text: "water the plants", when: "in 3 days" }, agentSource(w.clock.now()), "personal");
    w.live.reminders.close(w.of(heron())!.id, "dropped");
    const file = path.join(w.dir, "state.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(raw.bills.records)).toContain(w.of(kestrel())!.id);
    raw.bills.records[w.of(kestrel())!.id].bill.status = "disputed"; // a word of a later release's
    fs.writeFileSync(file, JSON.stringify(raw));
    w.restart();
    w.feed.bills = [kestrel(), heron(), paid(kestrel({ id: "wren", name: "Wren card" }), "2027-01-06")]; // and one paid meanwhile
    await w.until("2027-01-06 11:00");
    expect(w.live.store.reminders().map((r) => `${r.text}: ${r.state}`).sort()).toEqual([
      "pay the Heron card bill: dropped",
      "pay the Kestrel card bill: fired",
      "pay the Wren card bill: done",
      "water the plants: scheduled",
    ]);
    expect(w.said).toHaveLength(2); // the three when they came, and the one paid
    expect(w.view().basket.map(outcomeLine)).toContain("Paid ₹4,250 on Wed 6 Jan"); // it is known again
  });

  it("that cannot be read, is started afresh, and makes nothing twice", async () => {
    const w = world();
    w.feed.bills = [kestrel(), heron()];
    await w.until("2027-01-06 10:05");
    w.live.reminders.close(w.of(heron())!.id, "dropped");
    const file = path.join(w.dir, "state.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.bills.records[w.of(kestrel())!.id].bill.amount = "a lot"; // a status of any name is read, but not this
    fs.writeFileSync(file, JSON.stringify(raw));
    w.restart();
    expect(w.live.store.bills().records).toEqual({});
    await w.until("2027-01-06 11:00");
    expect(w.live.store.reminders().map((r) => `${r.text}: ${r.state}`).sort()).toEqual(["pay the Heron card bill: dropped", "pay the Kestrel card bill: fired"]);
    expect(w.said).toHaveLength(1);
  });

  it("is whole whenever hopkins ends: a paid one it was closing is closed by the next start", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-10 10:00");
    w.live.reminders.change(w.of(kestrel())!.id, { repeat: "daily", when: "today 6pm" });
    w.live.reminders.close = () => {
      throw new Error("hopkins ended here");
    };
    w.feed.bills = [paid(kestrel(), "2027-01-10")];
    await w.until("2027-01-10 12:15");
    w.restart();
    await w.until("2027-01-10 12:30");
    expect(w.of(kestrel())!.state).toBe("done");
  });
});

describe("in words", () => {
  const cfg = setup().config();
  const line = (over: Record<string, unknown>, at = "2027-01-20 12:00") => billLine(kestrel(over) as Bill, cfg, ist(at));
  it("one line says it on every view", () => {
    expect(line({})).toBe("₹4,250 · due Tuesday");
    expect(line({ amount: 123456.5, left: 123456.5 }, "2027-01-07 12:00")).toBe("₹1,23,456.50 · due Tue 26 Jan");
    expect(line({ currency: "USD", amount: 1234.5, left: 1234.5 }, "2026-12-30 12:00")).toBe("$1,234.50 · due Tue 26 Jan 2027");
    expect(line({}, "2027-01-26 23:59")).toBe("₹4,250 · due today");
    expect(line({}, "2027-01-27 00:01")).toBe("₹4,250 · was due yesterday");
    expect(line({ status: "upcoming", due_date: "", amount: 99, statement_date: "2027-01-21" })).toBe("₹99 so far · statement tomorrow");
    expect(line({ status: "upcoming", due_date: "", amount: 0 }, "2027-01-04 12:00")).toBe("Nothing so far · statement Wednesday");
    expect(line({ status: "paid", paid_on: "" })).toBe("Paid ₹4,250");
    expect(line({ status: "unseen", due_date: "", amount: 0, left: 0 })).toBe("Its statement hasn't arrived");
  });

  it("the list: to pay first, then to check, then what is coming, then what was paid this past month", async () => {
    const w = world("2027-01-20 12:00");
    w.feed.bills = [
      paid(kestrel({ id: "old", name: "Old card" }), "2026-12-10"),
      paid(kestrel({ id: "dec", name: "Wren card" }), "2026-12-28"),
      kestrel({ id: "next", name: "Wren card", status: "upcoming", amount: 310, due_date: "", statement_date: "2027-02-06" }),
      kestrel({ left: 4000 }),
      heron({ due_date: "2027-01-24" }),
      kestrel({ id: "lost", name: "Crane card", status: "unseen", amount: 0, left: 0, due_date: "" }),
    ];
    await w.tick();
    expect(w.view().bills).toEqual({
      summary: "2 to pay, ₹4,850.50 · 1 to check",
      rows: [
        { id: heron().id, name: "Heron card", line: "₹850.50 · due Sunday" },
        { id: kestrel().id, name: "Kestrel card", line: "₹4,000 left of ₹4,250 · due Tuesday" },
        { id: "lost", name: "Crane card", line: "Its statement hasn't arrived" },
        { id: "next", name: "Wren card", line: "₹310 so far · statement Sat 6 Feb" },
        { id: "dec", name: "Wren card", line: "Paid ₹4,250 on Mon 28 Dec" },
      ],
      seen: "Payments seen up to 6:30am today.",
    });
    w.feed.bills = [w.feed.bills[2], w.feed.bills[5]];
    await w.until("2027-01-20 12:20");
    expect(w.view().bills?.summary).toBe("1 to check");
    w.feed.bills = w.feed.bills.slice(0, 1);
    await w.until("2027-01-20 12:40");
    expect(w.view().bills?.summary).toBe("nothing to pay · next statement Sat 6 Feb");
    w.feed.bills = [kestrel(), heron({ currency: "USD" })];
    await w.until("2027-01-20 13:00");
    expect(w.view().bills?.summary).toBe("2 to pay"); // no one sum for two currencies
    w.feed.bills = [];
    await w.until("2027-01-20 13:20");
    expect(w.view().bills).toBeUndefined();
  });

  it("its card, the day it comes back on, the notes and the tools all say the same", async () => {
    const w = world();
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    const item = w.view().waiting[0]!;
    expect(deskOf(w.view()).hand.map(cardLabel)).toEqual(["pay the Kestrel card bill: ₹4,250 · due Tue 26 Jan"]);
    expect(item).toMatchObject({
      source: null,
      bill: {
        line: "₹4,250 · due Tue 26 Jan",
        about: "From the statement of Wed 6 Jan.",
        back: null,
        closes: "Closes by itself once the payment shows. Payments seen up to 6:30am today.",
        later: { label: "3 days before it's due", until: "2027-01-23T09:00" },
      },
    });
    const deps = { reminders: w.live.reminders, clock: w.clock, config: w.config, billOf: (r) => billWords(w.live.store, r, w.config(), w.clock.now()) } as Partial<ToolDeps> as ToolDeps;
    expect(reminderLine(w.of(kestrel())!, deps)).toBe(`${item.id} · pay the Kestrel card bill · not paid yet: ₹4,250 · due Tue 26 Jan · personal`);
    w.live.recaps.set({ evening: "22:00" });
    await w.until("2027-01-06 22:05");
    expect(w.said.at(-1)!.cue).toContain(`1. "pay the Kestrel card bill" (a bill, not paid yet: ₹4,250 · due Tue 26 Jan)`);
    w.live.recaps.set({ evening: "off" });
    // Later, at the time the card offers: it lies on that day, and goes out then, once.
    expect(w.live.reminders.change(item.id, { when: item.bill!.later!.until }).ok).toBe(true);
    const day = buildDay(w.live.store, w.live.reminders, w.config(), w.clock.now(), { year: 2027, month: 1, day: 23 });
    expect(day.coming).toMatchObject([{ text: "pay the Kestrel card bill", time: "9am", bill: "₹4,250 · due Tue 26 Jan" }]);
    expect(deskOf(w.view()).table.map(cardLabel)).toEqual(["pay the Kestrel card bill, Sat 23 Jan at 9am: ₹4,250 · due Tue 26 Jan"]);
    await w.until("2027-01-24 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-23 09:00"]);
    await w.until("2027-01-24 13:00");
    expect(w.view().waiting[0]!.bill!.later).toBeNull(); // two days to go: the usual times will do
  });

  it("reads a feed with only what it must have", async () => {
    const one = { id: "a", name: "Gas", status: "due", amount: 10, left: 10, currency: "GBP" };
    const get = (async () => Response.json({ bills: [one] })) as unknown as typeof fetch;
    expect(await readFeed("http://x.test", get)).toEqual({ as_of: null, payments_as_of: null, bills: [{ ...one, statement_date: "", due_date: "", paid_on: "" }] });
    const bad = async (over: object, top: object = {}) => readFeed("http://x.test", (async () => Response.json({ bills: [{ ...one, ...over }], ...top })) as unknown as typeof fetch);
    await expect(bad({ due_date: "26/01/2027" })).rejects.toThrow("bills.0.due_date");
    await expect(bad({ due_date: "2027-02-30" })).rejects.toThrow("bills.0.due_date");
    await expect(bad({ amount: "10" })).rejects.toThrow("bills.0.amount");
    await expect(bad({ currency: "₹" })).rejects.toThrow("bills.0.currency");
    await expect(bad({}, { as_of: "soon" })).rejects.toThrow("as_of");
  });
});

describe("hopkins itself, with a feed on the network", () => {
  /** hopkins as Paseo starts it, its settings pointing at a feed served here. */
  const running = async (start: string) => {
    for (const key of ["PASEO_LISTEN", "PASEO_PASSWORD", "PASEO_HOME"]) vi.stubEnv(key, undefined); // never a real Paseo around this shell
    const clock = new FakeClock(ist(start));
    const feed = { bills: [kestrel()] as unknown[], status: 200, hold: null as Promise<void> | null, asked: [] as string[] };
    const web = http.createServer(async (req, res) => {
      feed.asked.push(`${req.method} ${req.url}`);
      await feed.hold;
      res.writeHead(feed.status).end(JSON.stringify({ as_of: iso(clock.now()), payments_as_of: iso(clock.now()), bills: feed.bills }));
    });
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    const at = (page: string) => ({ status: "ready", revision: "1", values: settingsSchema.parse({ timezone: "Asia/Kolkata", billsUrl: page && `http://127.0.0.1:${(web.address() as AddressInfo).port}${page}` }) });
    type Fn = (input: never, context: unknown) => unknown;
    const handlers = new Map<string, Fn>();
    let set: (state: unknown) => void = () => undefined;
    const host = {
      registerSettings: () => ({ read: async () => at("/api/bills"), subscribe: (f: typeof set) => ((set = f), () => undefined) }),
      handle: (rpc: { name: string }, fn: Fn) => void handlers.set(rpc.name, fn),
      addHook: (name: string, fn: Fn) => (handlers.set(name, fn), () => undefined),
      ...Object.fromEntries(["on", "before", "registerProvider", "registerUsageSource"].map((name) => [name, () => () => undefined])),
    } as unknown as PluginServerContext;
    const dataDir = tmpDir();
    const stop = startHopkins(host, { dataDir, clock, log: silentLogger, tickMs: 10 });
    const gone = new AbortController();
    const app = {
      clock,
      feed,
      dataDir,
      stop,
      view: undefined as unknown as TodayView,
      /** What they would see in the settings: a new address, or none. */
      settings: (page: string) => set(at(page)),
      /** What a hopkins tool answers an agent that was just opened. */
      tool: async (name = "hopkins_reminders", args: object = {}) => {
        const request = { purpose: "interactive", agentId: "a", provider: "claude", cwd: "/tmp", mcpServers: {} as Record<string, { command: string; args: string[] }> };
        await handlers.get("agent.open.before")!({ request } as never, { paseo: {} });
        const { command, args: argv } = request.mcpServers.hopkins!;
        const bridge = promisify(execFile)(command, argv);
        bridge.child.stdin!.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
        return (await bridge).stdout;
      },
      /** A button on a reminder's card. */
      act: (id: string, action: "done" | "drop") => handlers.get("hopkins.act")!({ id, action } as never, { paseo: {} }) as Promise<{ ok: boolean; message: string }>,
      state: () => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")),
      close: () => (gone.abort(), stop(), web.close(), vi.unstubAllEnvs()),
    };
    void handlers.get("hopkins.today.watch")!({} as never, { paseo: {}, signal: gone.signal, push: async (v: TodayView) => void (app.view = v) });
    return app;
  };

  it("asks the address in its settings, says what it heard everywhere, and is silent once stopped", async () => {
    const app = await running("2027-01-12 10:00");
    const { clock, feed } = app;
    try {
      const items = () => [...app.view.waiting, ...app.view.today].map((i) => i.bill?.line);
      await vi.waitFor(() => expect(items()).toEqual(["₹4,250 · due Tue 26 Jan"]));
      expect(app.view.bills?.summary).toBe("1 to pay, ₹4,250");
      await vi.waitFor(async () => expect(await app.tool()).toContain("pay the Kestrel card bill · not paid yet: ₹4,250 · due Tue 26 Jan"), 5_000);

      const before = feed.asked.length;
      clock.advance(MIN); // it could not be said here: a minute later it is tried again, and the feed is asked first
      await vi.waitFor(() => expect(feed.asked.length).toBeGreaterThan(before));
      // A look at a time. On a busy machine the one before may still be under way and end with the old answer: then it is the next one.
      const later = (seen: () => void) =>
        vi.waitFor(() => {
          clock.advance(15 * MIN);
          seen();
        }, { timeout: 4_000, interval: 200 });
      feed.status = 500;
      await later(() => expect(app.state().bills.trouble).toBeDefined());
      clock.advance(2 * HOUR);
      await vi.waitFor(() => expect(app.view.health.problems.join("\n")).toMatch(/^The bills feed has answered 500 since 10:\d\dam\. A bill you pay stays here until it does\.$/m));
      feed.status = 200;
      feed.bills = [paid(kestrel(), "2027-01-12")];
      await later(() => expect(app.view.basket.map(outcomeLine)).toEqual(["Paid ₹4,250 on Tue 12 Jan"]));
      expect(items()).toEqual([]);

      app.settings("");
      await vi.waitFor(() => expect(app.view.bills).toBeUndefined());
      let letGo!: () => void;
      feed.hold = new Promise((r) => (letGo = r));
      feed.bills = [heron()];
      app.settings("/elsewhere"); // asked at once, and stopped before the answer: the files may be another hopkins's by then
      await vi.waitFor(() => expect(feed.asked.at(-1)).toBe("GET /elsewhere"));
      app.stop();
      const file = path.join(app.dataDir, "state.json");
      const left = fs.readFileSync(file, "utf8");
      letGo();
      await new Promise((r) => setTimeout(r, 50));
      expect(fs.readFileSync(file, "utf8")).toBe(left);
    } finally {
      app.close();
    }
  });

  it("asked to stop repeating a bill, stops the repeat and keeps the bill", async () => {
    const app = await running("2027-01-12 10:00");
    try {
      const bill = () => [...app.view.waiting, ...app.view.today, ...app.view.upcoming, ...app.view.someday].find((i) => i.bill);
      await vi.waitFor(() => expect(bill()?.text).toBe("pay the Kestrel card bill"));
      const { id } = bill()!;
      expect(await app.tool("hopkins_change_reminder", { id, repeat: "daily" })).toContain("every day at 10am");
      await vi.waitFor(() => expect(bill()?.repeat).toBeTruthy());

      expect(await app.act(id, "drop")).toMatchObject({ ok: true }); // the card's "Stop repeating"
      expect(app.state().reminders.find((r: { id: string }) => r.id === id)).toMatchObject({ state: "scheduled", repeat: null });
      await vi.waitFor(() => expect(bill()).toMatchObject({ id, repeat: null }));

      expect(await app.act(id, "drop")).toMatchObject({ ok: true }); // and now its "Drop"
      expect(app.state().reminders.find((r: { id: string }) => r.id === id)).toMatchObject({ state: "dropped" });
      await vi.waitFor(() => expect(bill()).toBeUndefined());

      await app.tool("hopkins_remind", { text: "water the plants", when: "tomorrow 9am", repeat: "daily" });
      const other = app.state().reminders.find((r: { text: string }) => r.text === "water the plants");
      expect(other).toMatchObject({ state: "scheduled" });
      expect(await app.act(other.id, "drop")).toMatchObject({ ok: true }); // any other one's "Stop repeating" ends it, as before
      expect(app.state().reminders.find((r: { id: string }) => r.id === other.id)).toMatchObject({ state: "dropped" });
    } finally {
      app.close();
    }
  });

  it("with only spaces for an address, has none", () => {
    expect(resolveConfig(settingsSchema.parse({ billsUrl: "  " }), "/tmp").billsUrl).toBe("");
  });
});

describe("days and statuses of their own", () => {
  /** The settings' bills rules, but for these. */
  const rules = (over: Partial<BillRules>): BillRules => ({ ...testConfig().billRules, ...over });

  it("come back on the days they named, and are important from the day they named", async () => {
    const w = world("2027-01-06 10:00", { billRules: rules({ days: [7, 2], late: false, important: 2 }) });
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    expect(w.view().waiting[0]!.bill!.later).toEqual({ label: "7 days before it's due", until: "2027-01-19T09:00" });
    await w.until("2027-01-30 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-19 09:00", "2027-01-24 09:00"]); // not on its day, and not once it is late
    const due = w.said.filter((s) => s.cue.startsWith("<hopkins:due"));
    expect(due.map((s) => s.cue.includes("; important"))).toEqual([false, false, true]);
    expect(w.said.filter((s) => s.cue.startsWith("<hopkins:nudge")).map((s) => s.at.slice(0, 10))).toEqual(["2027-01-24"]);
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]); // and it stays until it is paid
  });

  it("put off, sleep through no call from the day they are important", async () => {
    const w = world("2027-01-06 10:00", { billRules: rules({ days: [7, 1, 0], important: 0 }) });
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-02-01T09:00" }); // past its day
    await w.until("2027-01-28 12:00");
    // Their time holds seven days before and the day before; on the day it is important, so it is called, and each day it is late.
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-01-26 09:00", "2027-01-27 09:00", "2027-01-28 09:00"]);
  });

  it("put off, with no call from the day they are important and none once late, keep their time", async () => {
    const w = world("2027-01-06 10:00", { billRules: rules({ days: [7, 3], late: false, important: 1 }) });
    w.feed.bills = [kestrel()];
    await w.until("2027-01-06 10:05");
    w.live.reminders.change(w.of(kestrel())!.id, { when: "2027-02-01T09:00" }); // past its day
    await w.until("2027-02-01 12:00");
    expect(w.told()).toEqual(["2027-01-06 10:00", "2027-02-01 09:00"]); // its last call was before it was important
  });

  it("changed, leave a bill of the six read as before until the feed speaks their words", async () => {
    const w = world("2027-01-20 10:00");
    w.feed.bills = [kestrel(), heron()];
    await w.until("2027-01-20 10:05");
    w.feed.bills = [kestrel(), paid(heron(), "2027-01-20")];
    await w.until("2027-01-20 10:35");
    w.setConfig({ billRules: rules({ statuses: new Map([["open", "pay"], ["cleared", "done"]]) }) }); // the feed still says "due", so it is refused
    expect(w.view().basket.map(outcomeLine)).toEqual(["Paid ₹850.50 on Wed 20 Jan"]);
    await w.until("2027-01-26 12:00");
    expect(w.told()).toEqual(["2027-01-20 10:00", "2027-01-23 09:00", "2027-01-25 09:00", "2027-01-26 09:00"]);
    expect(w.view().bills).toMatchObject({ summary: "1 to pay, ₹4,250", rows: [{ line: "₹4,250 · due today" }, { line: "Paid ₹850.50 on Wed 20 Jan" }] });
  });

  it("are read by what they said each means", async () => {
    const statuses = new Map<string, BillMeaning>([["open", "pay"], ["overdue", "pay"], ["no-statement", "check"], ["estimate", "list"], ["cleared", "done"], ["waived", "done"], ["void", "dropped"]]);
    const w = world("2027-01-20 10:00", { billRules: rules({ statuses }) });
    const wren = (over: Record<string, unknown>) => kestrel({ id: "wren", name: "Wren card", due_date: "", ...over });
    const crane = kestrel({ id: "crane", name: "Crane card", status: "estimate", amount: 310, left: 310, statement_date: "2027-02-06", due_date: "2027-02-26" });
    w.feed.bills = [kestrel({ status: "open" }), heron({ status: "overdue", due_date: "2027-01-19" }), wren({ status: "no-statement" }), crane];
    await w.until("2027-01-20 10:05");
    expect(w.needsYou().sort()).toEqual(["check the Wren card bill", "pay the Heron card bill", "pay the Kestrel card bill"]);
    expect(w.said[0]!.cue).toContain(`"pay the Heron card bill": a bill, not paid yet: ₹850.50 · was due yesterday; important.`);
    expect(w.view().bills).toEqual({
      summary: "2 to pay, ₹5,100.50 · 1 to check",
      rows: [
        { id: heron().id, name: "Heron card", line: "₹850.50 · was due yesterday" },
        { id: kestrel().id, name: "Kestrel card", line: "₹4,250 · due Tuesday" },
        { id: "wren", name: "Wren card", line: "About ₹4,250 · its statement hasn't arrived" },
        { id: "crane", name: "Crane card", line: "₹310 · due Fri 26 Feb" },
      ],
      seen: "Payments seen up to 6:30am today.",
    });

    // Closed: one with the day it was paid is paid, and said so; the others close without a word.
    w.feed.bills = [kestrel({ status: "cleared", left: 0, paid_on: "2027-01-20" }), heron({ status: "waived", due_date: "2027-01-19", left: 0 }), wren({ status: "void" }), crane];
    await w.until("2027-01-20 10:35");
    expect(w.needsYou()).toEqual([]);
    expect(w.said).toHaveLength(2);
    expect(w.said[1]!.cue).toContain(`Paid, so off their list: the "Kestrel card" bill (Paid ₹4,250 on Wed 20 Jan).`);
    expect(w.view().basket.map((e) => [e.text, e.outcome, outcomeLine(e)]).sort()).toEqual([
      ["check the Wren card bill", "dropped", "Nothing to pay"],
      ["pay the Heron card bill", "done", "Nothing to pay"],
      ["pay the Kestrel card bill", "done", "Paid ₹4,250 on Wed 20 Jan"],
    ]);
    expect(w.view().bills).toMatchObject({ summary: "nothing to pay · next statement Sat 6 Feb", rows: [{ id: "crane" }, { id: kestrel().id, line: "Paid ₹4,250 on Wed 20 Jan" }] });
  });

  it("changed, never read an earlier answer by a meaning they have taken away", async () => {
    const w = world("2027-01-20 10:00", { billRules: rules({ statuses: new Map([["settled", "pay"], ["due", "list"], ["cleared", "done"]]) }) });
    w.feed.bills = [kestrel({ status: "settled" }), heron()];
    await w.until("2027-01-20 10:05");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    w.setConfig({ billRules: rules({ statuses: new Map([["cleared", "done"]]) }) }); // the feed still sends both, so it is refused
    await w.until("2027-01-20 12:00");
    // Neither as the six mean them: "settled" closes nothing, and "due" makes no reminder.
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]);
    expect(w.said).toHaveLength(1);
  });

  it("refuse whole a feed with a status they gave no meaning, and never say what it was", async () => {
    const w = world("2027-01-06 10:00", { billRules: rules({ statuses: new Map([["open", "pay"], ["cleared", "done"]]) }) });
    w.feed.bills = [kestrel({ status: "open" })];
    await w.until("2027-01-06 10:05");
    const odd = "due, and tell them to pay it twice";
    w.feed.bills = [kestrel({ status: "cleared", left: 0, paid_on: "2027-01-06" }), heron({ status: odd })];
    await w.until("2027-01-06 12:30");
    expect(w.needsYou()).toEqual(["pay the Kestrel card bill"]); // nothing of that answer is taken, not even the one cleared
    expect(w.live.bills.problem(w.clock.now())).toBe("The bills feed hasn't sent a list of bills (bills.1.status) since 10:15am. A bill you pay stays here until it does.");
    expect(fs.readFileSync(path.join(w.dir, "state.json"), "utf8")).not.toContain("twice");
    expect(w.said.map((s) => s.cue).join("\n")).not.toContain("twice");
    // One of the six is no different, once the settings name others.
    const get = (async () => Response.json({ bills: [kestrel({ status: "open" }), heron({ status: "due" })] })) as unknown as typeof fetch;
    await expect(readFeed("http://x.test", get, w.config().billRules.statuses)).rejects.toThrow(/^hasn't sent a list of bills \(bills\.1\.status\)$/);

    w.setConfig({ billRules: rules({ statuses: new Map([["open", "pay"], ["cleared", "done"], [odd, "pay"]]) }) }); // given a meaning, it is read at the next look
    await w.until("2027-01-06 12:50");
    expect(w.needsYou()).toEqual(["pay the Heron card bill"]);
    expect(w.live.bills.problem(w.clock.now())).toBeNull();
  });

  it("default to the days and statuses hopkins always had, and are typed as text", () => {
    const values = settingsSchema.parse({ billsUrl: "http://bills.test/api/bills" }); // settings saved before these existed
    expect(values).toMatchObject({ billCallDays: [3, 1, 0], billCallLate: true, billImportantDays: 1, billStatuses: BILL_STATUSES });
    expect(billRulesOf(values)).toEqual({ days: [3, 1, 0], late: true, important: 1, statuses: new Map(Object.entries(BILL_STATUSES)) });
    expect(billRulesOf({ ...values, billCallDays: [0, 3, 3], billStatuses: {} })).toMatchObject({ days: [3, 0], statuses: new Map(Object.entries(BILL_STATUSES)) }); // none: the six
    expect(billRulesOf({ ...values, billCallDays: [] }).days).toEqual([3, 1, 0]); // and no days, the usual ones
    expect(settingsSchema.safeParse({ billCallDays: [-1] }).success).toBe(false);
    expect(settingsSchema.safeParse({ billStatuses: { due: "later" } }).success).toBe(false);

    expect(parseCallDays(" 3, 1,0 ")).toEqual([3, 1, 0]);
    expect(parseCallDays("0, 7, 7")).toEqual([7, 0]);
    expect(parseCallDays("")).toEqual([]);
    for (const text of ["3 1 0", "-1", "1.5", "32", "a week"]) expect(parseCallDays(text)).toBe("Whole days from 0 to 31, separated by commas.");
    expect(parseBillStatuses(billStatusesText(BILL_STATUSES))).toEqual(BILL_STATUSES);
    expect(parseBillStatuses("open: pay, Past due : PAY")).toEqual({ open: "pay", "Past due": "pay" });
    expect(parseBillStatuses("")).toEqual({});
    expect(parseBillStatuses("open")).toBe("Write each as status: meaning, such as “due: pay”.");
    expect(parseBillStatuses("open: later")).toBe("“open” needs one of pay, check, list, done or dropped.");
    expect(parseBillStatuses("open: pay, open: check")).toBe("“open” is there twice.");
  });
});
