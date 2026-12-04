// Recurring tasks on the simulated Paseo (test/sim.ts): the real SeriesBook and TaskRunner, fake
// agents, and a clock that runs days in a second. It proves the Lyric refresh series runs once per
// slot for days, never two at once, through a plugin restart, a daemon restart, a hang across a
// slot, failures (a retry only before the next slot), downtime, and quiet when healthy.

import { describe, expect, it } from "vitest";
import { parseLocalIso, zonedToInstant } from "../shared/time";
import { HOUR, MIN, Sim, type Step } from "./sim";

const IST = "Asia/Kolkata";
const ist = (iso: string) => zonedToInstant(parseLocalIso(iso)!, IST);
const at = (t: number) => new Date(t + 5.5 * HOUR).toISOString().slice(5, 16).replace("T", " ");
const SLOTS = ["01:00", "06:00", "11:00", "16:00", "21:00"];
const TEXT = "Lyric accounts auth refresh";
const healthy: Step[] = [{ work: 3 * MIN, every: 30_000 }, { report: "done", text: "Lyric auth: all healthy" }];
const refreshed: Step[] = [{ work: 4 * MIN, every: 30_000 }, { report: "done", text: "Lyric auth: AWS refreshed (expired 2h ago → live)." }];

function lyricSim(scripts: Step[][], extra: Record<string, unknown> = {}, start = "2026-12-04T13:00") {
  const sim = new Sim({ start: new Date(ist(start)).toISOString(), scripts: { [TEXT]: scripts } });
  const r = sim.book.create({ text: TEXT, instructions: "Lyric accounts authentication refresh (scheduled run). Refresh only what expired.", repeat: "daily", at: SLOTS, ...extra }, sim.source, "personal");
  if (!r.ok) throw new Error(r.error);
  const id = r.series.id;
  const runs = () => sim.env.store.tasks().filter((t) => t.series?.id === id);
  const starts = () => sim.created.filter((c) => c.task === TEXT).map((c) => at(c.at));
  return { sim, id, runs, starts };
}

describe("the Lyric refresh as one recurring task, on a fast clock", () => {
  it("three days: one run per slot, on time, never two at once, each told once", async () => {
    const { sim, runs, starts } = lyricSim([healthy, refreshed, healthy]);
    await sim.run(3 * 24 * HOUR);
    expect(starts()).toEqual([
      "12-04 16:00", "12-04 21:00",
      "12-05 01:00", "12-05 06:00", "12-05 11:00", "12-05 16:00", "12-05 21:00",
      "12-06 01:00", "12-06 06:00", "12-06 11:00", "12-06 16:00", "12-06 21:00",
      "12-07 01:00", "12-07 06:00", "12-07 11:00",
    ]);
    expect(sim.maxAliveSameTask).toBe(1);
    expect(runs().every((t) => t.state === "done")).toBe(true);
    expect(sim.told).toHaveLength(15);
    expect(new Set(sim.told.map((t) => t.id)).size).toBe(15);
  }, 120_000);

  it("a run that hangs across a slot: that slot is skipped with a note, the next runs once it is done", async () => {
    const hang: Step[] = [{ work: 6 * HOUR, every: 60_000 }, { report: "done", text: "Lyric auth: AWS refreshed after a slow SSO." }];
    const { sim, id, starts } = lyricSim([hang, healthy]);
    await sim.run(14 * HOUR); // to 3am on the 5th
    expect(starts()).toEqual(["12-04 16:00", "12-05 01:00"]);
    expect(sim.book.get(id)!.skips.map((k) => [at(k.at), k.why])).toEqual([["12-04 21:00", "the previous run was still going"]]);
    expect(sim.notes.filter((n) => n.includes("skipped"))).toEqual([`"${TEXT}": skipped the 9pm run: the previous run was still going. Next run tomorrow 1am.`]);
    expect(sim.maxAliveSameTask).toBe(1);
  }, 120_000);

  it("'Try again' or Resume on an earlier run while another run of the series works: refused, never two at once", async () => {
    const fail: Step[] = [{ work: 2 * MIN }, { say: 'x\n<hopkins-report status="failed" retry="no">\nLyric auth: the SSO page was down.\n</hopkins-report>' }];
    const long: Step[] = [{ work: 30 * MIN, every: 30_000 }, { report: "done", text: "Lyric auth: all healthy" }];
    const { sim, runs } = lyricSim([fail, long]);
    await sim.run(8 * HOUR + 5 * MIN); // 21:05: the 4pm run failed; the 9pm run works
    const four = runs().find((t) => at(t.series!.at) === "12-04 16:00")!;
    expect(four.state).toBe("failed");
    const r = await sim.runner.runNow(four.id);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("is still going (the 9pm run)");
    await sim.run(30 * MIN);
    expect(sim.maxAliveSameTask).toBe(1);
  }, 120_000);

  it("quiet when healthy, after a stall was told: the healthy end is told too", async () => {
    const hang: Step[] = [{ hang: 70 * MIN }, { report: "done", text: "Lyric auth: all healthy" }];
    const { sim } = lyricSim([hang], { quiet: "Lyric auth: all healthy" });
    await sim.run(3 * HOUR + 80 * MIN); // 4pm run hangs 70 min (stalled at 60, told), then healthy
    expect(sim.notes.some((n) => n.includes("no sign of progress"))).toBe(true);
    expect(sim.told.map((t) => t.state)).toEqual(["done"]);
    expect(sim.quieted).toHaveLength(0);
  }, 120_000);

  it("quiet when healthy, after a retry was told: the outcome is told too", async () => {
    const soon: Step[] = [{ work: 2 * MIN }, { say: 'x\n<hopkins-report status="failed" retry="in 20m">\nLyric auth: the SSO page was down.\n</hopkins-report>' }];
    const { sim } = lyricSim([soon, healthy], { quiet: "Lyric auth: all healthy" });
    await sim.run(3 * HOUR + 40 * MIN); // 16:40: failed, retry notice told, retried at 16:22, healthy
    expect(sim.told.map((t) => t.state)).toEqual(["scheduled", "done"]);
    expect(sim.quieted).toHaveLength(0);
  }, 120_000);

  it("hopkins restarts in the middle of a run: it loses and duplicates nothing", async () => {
    const long: Step[] = [{ work: 20 * MIN, every: 30_000 }, { report: "done", text: "Lyric auth: AWS refreshed." }];
    const { sim, runs, starts } = lyricSim([long, healthy]);
    await sim.run(3 * HOUR + 5 * MIN); // 16:05: the 4pm run is at work
    expect(runs().map((t) => t.state)).toEqual(["running"]);
    sim.restartPlugin();
    await sim.run(6 * HOUR); // to 22:05
    expect(starts()).toEqual(["12-04 16:00", "12-04 21:00"]);
    expect(runs().map((t) => t.state)).toEqual(["done", "done"]);
    expect(sim.told.filter((t) => t.state === "done")).toHaveLength(2);
    expect(sim.maxAliveSameTask).toBe(1);
  }, 120_000);

  it("the daemon restarts mid-run: the run is picked up in place, and the next slot is not doubled", async () => {
    const long: Step[] = [{ work: 30 * MIN, every: 30_000 }, { report: "done", text: "Lyric auth: GCP refreshed." }];
    const { sim, runs, starts } = lyricSim([long, healthy]);
    await sim.run(3 * HOUR + 10 * MIN); // 16:10
    sim.restartDaemon();
    await sim.run(2 * MIN);
    sim.reconnect();
    await sim.run(5 * HOUR + 30 * MIN); // to ~21:50
    expect(starts()).toEqual(["12-04 16:00", "12-04 21:00"]); // the 4pm run's agent was resumed, not replaced
    expect(runs().every((t) => t.state === "done")).toBe(true);
    expect(sim.maxAliveSameTask).toBe(1);
  }, 120_000);

  it("a failure is tried again only before the next slot; later advice gives way to the next run", async () => {
    const soon: Step[] = [{ work: 2 * MIN }, { say: 'Working.\n<hopkins-report status="failed" retry="in 20m">\nLyric auth: the SSO page was down.\n</hopkins-report>' }];
    const late: Step[] = [{ work: 2 * MIN }, { say: 'Working.\n<hopkins-report status="failed" retry="in 7h">\nLyric auth: Azure is down for maintenance.\n</hopkins-report>' }];
    const { sim, runs, starts } = lyricSim([soon, healthy, late, healthy]);
    await sim.run(3 * HOUR + 40 * MIN); // 16:40: 4pm failed, retried at ~16:22, done
    expect(starts()).toEqual(["12-04 16:00", "12-04 16:22"]);
    expect(runs()[0]).toMatchObject({ state: "done" });
    await sim.run(5 * HOUR); // 21:40: the 9pm run failed with "in 7h" (after 1am): no retry
    const nine = runs().find((t) => at(t.series!.at) === "12-04 21:00")!;
    expect(nine.state).toBe("failed");
    expect(nine.retry).toBeUndefined();
    await sim.run(4 * HOUR); // 1:40am: the 1am run went
    expect(starts()).toEqual(["12-04 16:00", "12-04 16:22", "12-04 21:00", "12-05 01:00"]);
    expect(sim.maxAliveSameTask).toBe(1);
  }, 120_000);

  it("offline at a slot: a short outage runs it late, a long one skips it, never doubled", async () => {
    const { sim, id, starts, runs } = lyricSim([healthy]);
    await sim.run(2 * HOUR + 50 * MIN); // 15:50
    sim.env.clock.advance(70 * MIN); // hopkins down to 17:00
    await sim.run(10 * MIN);
    expect(starts()).toEqual(["12-04 17:00"]);
    expect(runs()[0]!.lateFrom).toBe(ist("2026-12-04T16:00"));
    await sim.run(3 * HOUR + 40 * MIN); // 20:50
    sim.env.clock.advance(2 * HOUR); // down to 22:50: 9pm is 110 min ago
    await sim.run(10 * MIN);
    expect(starts()).toEqual(["12-04 17:00"]);
    expect(sim.book.get(id)!.skips.at(-1)).toMatchObject({ at: ist("2026-12-04T21:00"), why: "hopkins was offline then" });
    await sim.run(3 * HOUR); // 2am: the 1am slot ran on time
    expect(starts()).toEqual(["12-04 17:00", "12-05 01:00"]);
  }, 120_000);

  it("quiet when healthy: a healthy report is kept, not told; a refresh, a question and a failure are told", async () => {
    const ask: Step[] = [{ work: MIN }, { ask: "Lyric auth: which Google Authenticator code?" }];
    const fail: Step[] = [{ work: MIN }, { say: 'x\n<hopkins-report status="failed" retry="no">\nLyric auth: all healthy, but the status script crashed.\n</hopkins-report>' }];
    const { sim, runs } = lyricSim([healthy, refreshed, ask, fail], { quiet: "Lyric auth: all healthy" });
    await sim.run(18 * HOUR); // 4pm, 9pm, 1am, 6am
    expect(runs().map((t) => t.state)).toEqual(["done", "done", "needs-you", "failed"]);
    expect(sim.quieted.map((t) => t.report)).toEqual(["Lyric auth: all healthy"]);
    expect(sim.told.map((t) => t.state)).toEqual(["done", "needs-you", "failed"]);
    // The quiet run's tab still closes (its report "reached" them when it finished).
    await sim.run(5 * MIN);
    const quietAgent = runs()[0]!.agentId!;
    expect(sim.agents.get(quietAgent)!.archived).toBe(sim.env.config().closeDoneRunsAfterMs !== null);
  }, 120_000);
});
