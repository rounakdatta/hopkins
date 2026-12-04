// Seeds the isolated daemon's hopkins with the scene of the recurring-tasks screenshots: a cloud
// login refresh five times a day and a monthly filing, as one-off tasks (SERIES_MODE=before: how
// 0.5.1 had to keep them, one card per time) or as two recurring tasks (after: one row each), with
// the same reminders beside them ("go to bed" every day, stopping by itself). Sample data only.
// Run it while hopkins is OUT of that daemon (a running hopkins writes the file over).
//
//   SERIES_MODE=before|after npx tsx scripts/sim/seed-series.ts <hopkins data dir> <work folder>

import fs from "node:fs";
import { consoleLogger } from "../../server/log";
import { Reminders, systemClock } from "../../server/reminders";
import { resolveConfig } from "../../server/config";
import { Store } from "../../server/store";
import { Tasks } from "../../server/tasks";
import { settingsSchema } from "../../shared/settings";
import { localDateOf, zonedToInstant, addDays } from "../../shared/time";

const [dataDir, work] = process.argv.slice(2);
const mode = process.env.SERIES_MODE ?? "after";
if (!dataDir || !work) {
  console.error("usage: SERIES_MODE=before|after seed-series.ts <hopkins data dir> <work folder>");
  process.exit(2);
}
fs.mkdirSync(work, { recursive: true });
const TZ = process.env.SIM_TZ ?? "Asia/Kolkata";
const store = new Store(dataDir, consoleLogger);
store.load();
const cfg = resolveConfig(settingsSchema.parse({ timezone: TZ, personalFolder: work }), dataDir);
const reminders = new Reminders(store, systemClock, () => cfg);
const tasks = new Tasks(store, reminders, systemClock, () => cfg);
const source = { via: "thread" as const, agentId: "sim-thread", agentTitle: "hopkins", cwd: work, at: Date.now() };
const now = Date.now();
const today = localDateOf(now, TZ);
const at = (dayOffset: number, hour: number, minute = 0) => zonedToInstant({ ...addDays(today, dayOffset), hour, minute }, TZ);
const fake = (text: string) => `FAKE ${JSON.stringify({ speed: 60, steps: [{ work: "3m", every: "30s" }, { report: "done", text }] })}`;
const LYRIC = "Lyric accounts auth refresh";
const LYRIC_BRIEF = `Cloud logins refresh (scheduled run, sample brief). Refresh only what has expired; leave healthy providers alone.\n${fake("Lyric auth: all healthy")}`;
const PAYSLIP = "monthly payslip: file this month's payslip from the lyric mailbox into Nextcloud";
const PAYSLIP_BRIEF = `Monthly payslip filing (sample brief). Follow the runbook exactly.\n${fake("Dec 2026 payslip filed.")}`;
const SLOTS = [1, 6, 11, 16, 21];

// The same reminders in both scenes.
const remind = (input: Parameters<Reminders["create"]>[0]) => {
  const r = reminders.create(input, source, "personal");
  if (!r.ok) throw new Error(r.error);
  return r.reminder;
};
const bed = remind({ text: "go to bed", when: "today 11pm", repeat: "daily" });
store.put({ ...bed, until: { check: "Did they wake by 07:30? (sample)", checkAt: "09:00", inARow: 7, streak: 0, log: [], taskId: null, nextCheckAt: at(1, 9) } });
remind({ text: "water the ferns", when: "today 7pm" });
remind({ text: "call Ma", when: "sunday 10am", repeat: "every sunday" });

/** A finished run of the refresh earlier today, as the real store had (done, with its report). */
function doneRun(text: string, slot: number, report: string, seriesId?: string) {
  const started = at(0, slot) + 20_000;
  store.putTask({
    id: `t_seed${String(slot).padStart(2, "0")}`,
    text,
    instructions: LYRIC_BRIEF,
    scope: "personal",
    state: "done",
    tz: TZ,
    dueAt: at(0, slot),
    cwd: work,
    agentId: `seed-agent-${slot}`,
    attempts: 1,
    createdAt: at(0, slot) - 3_600_000,
    updatedAt: started + 200_000,
    startedAt: started,
    finishedAt: started + 200_000,
    report,
    reported: `done:0:${report}`,
    source,
    runs: [{ agentId: `seed-agent-${slot}`, startedAt: started, how: "first", endedAt: started + 200_000, outcome: "done" }],
    ...(seriesId ? { series: { id: seriesId, at: at(0, slot) } } : {}),
  });
}

const pastSlots = SLOTS.filter((h) => at(0, h) < now - 10 * 60_000);
if (mode === "before") {
  // 0.5.1: a series made of one-off tasks, three days ahead, one card per time.
  for (const h of pastSlots) doneRun(`${LYRIC} (${String(h).padStart(2, "0")}:00 slot)`, h, h === 6 ? "Lyric auth: AWS refreshed (expired 3h ago → live on both profiles)." : "Lyric auth: all healthy");
  for (let d = 0; d <= 3; d++) {
    for (const h of SLOTS) {
      const t = at(d, h);
      if (t <= now || t > now + 72 * 3_600_000) continue;
      const r = tasks.create({ text: `${LYRIC} (${String(h).padStart(2, "0")}:00 slot)`, instructions: LYRIC_BRIEF, when: new Date(t).toISOString() }, source, "personal");
      if (!r.ok) throw new Error(r.error);
    }
  }
  for (const month of ["2027-01-03T10:00", "2027-02-03T10:00", "2027-03-03T10:00", "2027-04-03T10:00", "2027-05-03T10:00", "2027-06-03T10:00"]) {
    const r = tasks.create({ text: PAYSLIP, instructions: PAYSLIP_BRIEF, when: month }, source, "personal");
    if (!r.ok) throw new Error(r.error);
  }
} else {
  // 0.5.2: two recurring tasks, one row each.
  const { SeriesBook } = await import("../../server/series");
  const book = new SeriesBook(store, tasks, reminders, systemClock, () => cfg, consoleLogger);
  const lyric = book.create({ text: LYRIC, instructions: LYRIC_BRIEF, repeat: "daily", at: ["01:00", "06:00", "11:00", "16:00", "21:00"] }, source, "personal");
  if (!lyric.ok) throw new Error(lyric.error);
  const pay = book.create({ text: PAYSLIP, instructions: PAYSLIP_BRIEF, repeat: "on the 3rd of every month", when: "2027-01-03T10:00" }, source, "personal");
  if (!pay.ok) throw new Error(pay.error);
  // Its runs so far today (as the cut-over keeps the one-offs' history, these stand for them).
  for (const h of pastSlots) doneRun(LYRIC, h, h === 6 ? "Lyric auth: AWS refreshed (expired 3h ago → live on both profiles)." : "Lyric auth: all healthy", lyric.series.id);
  store.putSeries({ ...book.get(lyric.series.id)!, runs: pastSlots.length });
}
store.save();
console.log(`seeded (${mode}): ${store.tasks().length} tasks, ${store.series().length} series, ${store.reminders().length} reminders`);
