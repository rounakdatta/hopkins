// Tasks on other computers, on the simulated Paseo (test/sim.ts): the real TaskRunner, SeriesBook and
// TabCloser with a second computer that goes offline, restarts and comes back while hopkins goes on.
// What they hold to: a task set for a computer runs there or not at all, an absence is waited out and
// said, nothing runs twice, and what happens on one computer never moves another one's work.

import { describe, expect, it } from "vitest";
import { buildRuns } from "../server/runs";
import { runLine } from "../shared/runs";
import { headline, said, upcoming } from "../client/words";
import { deskOf, machineLine } from "../client/places";
import { taskCueText, taskPrompt } from "../server/prompts";
import { parseLocalIso, zonedToInstant } from "../shared/time";
import { HOUR, MIN, Sim, type Step } from "./sim";

const quick: Step[] = [{ work: 3 * MIN, every: 30_000 }, { report: "done", text: "Backed up 41 files." }];
const long: Step[] = [{ work: 2 * HOUR, every: 30_000 }, { report: "done", text: "Built and tested." }];
const on = Sim.on;
const where = (sim: Sim) => sim.created.map((c) => c.computer);

describe("a task set for another computer", () => {
  it("runs there, never on hopkins's own, and is told here like any other", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick], "water the plants": [quick] } });
    const there = sim.create("back up the laptop", on("heron"));
    const here = sim.create("water the plants");
    await sim.run(10 * MIN);
    expect(sim.created.map((c) => [c.task, c.computer])).toEqual([["back up the laptop", "srv_heron"], ["water the plants", ""]]);
    expect([sim.task(there).state, sim.task(here).state]).toEqual(["done", "done"]);
    expect(sim.told.map((t) => t.text).sort()).toEqual(["back up the laptop", "water the plants"]);
    // Its transcript is on the other computer: how it ended came from Paseo, and no file was read for it.
    expect(sim.readElsewhere).toBe(0);
  });

  it("says where it works in its brief, and which computer it was in what the user is told", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick], "water the plants": [quick] } });
    const there = sim.create("back up the laptop", on("heron"));
    const here = sim.create("water the plants");
    const cfg = sim.env.config();
    expect(taskPrompt(sim.task(there), cfg, sim.now)).toContain("You are working on heron");
    expect(taskPrompt(sim.task(here), cfg, sim.now)).not.toContain("You are working on");
    await sim.run(10 * MIN);
    const cue = (id: string) => taskCueText({ id: "d_1", reminderIds: [], kind: "note", task: { id, state: "done" }, createdAt: sim.now, state: "pending", attempts: 0 }, sim.task(id), sim.now, cfg);
    expect(cue(there)).toContain('It was for their computer "heron": name that computer in the opening words');
    expect(cue(here)).not.toContain("computer");
  });

  it("waits while that computer is offline, says so, and starts the moment it is back", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick] } });
    const id = sim.create("back up the laptop", on("heron"));
    sim.goesOffline("heron");
    await sim.run(10 * MIN);
    expect(sim.created).toEqual([]);
    const [task] = sim.view().tasks;
    expect(task!.live).toMatchObject({ state: "away", line: "Waiting for heron, which has been offline since 10pm" });
    expect(task!.time).toBe("When heron is back");
    expect(said(upcoming(sim.view())[0]!)).toBe("back up the laptop, when heron is back");
    // Nothing a tap could do about it, except calling it off.
    expect(task!.controls).toEqual({ answer: false, stop: false, pause: false, resume: false, nudge: false });
    // A dropped connection is no news; a quarter of an hour is, once.
    expect(sim.notes).toEqual([]);
    await sim.run(50 * MIN);
    expect(sim.notes).toEqual(['heron has been offline since 10pm. Waiting for it: "back up the laptop". hopkins carries on by itself once it is back.']);
    sim.isBack("heron");
    await sim.run(30_000);
    expect(where(sim)).toEqual(["srv_heron"]);
    await sim.run(5 * MIN);
    expect(sim.task(id)).toMatchObject({ state: "done", attempts: 1 });
    expect(sim.view().tasks.find((t) => t.id === id)!.live).toBeNull();
  });

  it("is not told of an absence that ends before it matters", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick] } });
    sim.create("back up the laptop", { ...on("heron"), when: "in 2h" });
    sim.goesOffline("heron");
    await sim.run(HOUR);
    sim.isBack("heron");
    await sim.run(2 * HOUR);
    expect(sim.notes).toEqual([]);
    expect(sim.told.map((t) => t.state)).toEqual(["done"]);
  });

  it("back hours later, is not run blindly: it says whose absence it was, and waits to be asked", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick] } });
    const id = sim.create("back up the laptop", on("heron"));
    sim.goesOffline("heron");
    await sim.run(5 * HOUR);
    // Not decided while nobody can tell when it will be back.
    expect(sim.task(id).state).toBe("scheduled");
    sim.isBack("heron");
    await sim.run(MIN);
    expect(sim.task(id).state).toBe("missed");
    expect(sim.created).toEqual([]);
    const view = sim.view().tasks.find((t) => t.id === id)!;
    expect(view.absent).toBe("heron");
    const cue = taskCueText({ id: "d_1", reminderIds: [], kind: "note", task: { id, state: "missed" }, createdAt: sim.now, state: "pending", attempts: 0 }, sim.task(id), sim.now, sim.env.config());
    expect(cue).toContain("because heron was offline then");
    // "Do it now" runs it there.
    expect(await sim.runner.runNow(id)).toMatchObject({ ok: true });
    await sim.run(5 * MIN);
    expect(sim.task(id).state).toBe("done");
    expect(where(sim)).toEqual(["srv_heron"]);
  });

  it("with a deadline that passes while its computer is away, is settled then and there", async () => {
    const sim = new Sim({ scripts: { "book the slot": [quick] } });
    const id = sim.create("book the slot", { ...on("heron"), by: "in 1h" });
    sim.goesOffline("heron");
    await sim.run(65 * MIN);
    expect(sim.task(id).state).toBe("missed");
    expect(sim.told.map((t) => t.state)).toEqual(["missed"]);
    sim.isBack("heron");
    await sim.run(10 * MIN);
    expect(sim.created).toEqual([]);
  });

  it("set off by hand while its computer is away, says when it starts, and starts then", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick] } });
    const id = sim.create("back up the laptop", { ...on("heron"), when: "tomorrow 9am" });
    sim.goesOffline("heron");
    expect(await sim.runner.runNow(id)).toEqual({ ok: true, message: 'heron cannot be reached right now: "back up the laptop" starts as soon as it is back.' });
    await sim.run(5 * MIN);
    expect(sim.created).toEqual([]);
    sim.isBack("heron");
    await sim.run(5 * MIN);
    expect(sim.task(id).state).toBe("done");
  });
});

describe("a run at work on a computer that goes offline", () => {
  it("goes on there; nothing starts beside it, and its end is read when the computer is back", async () => {
    const sim = new Sim({ scripts: { "build it": [long] } });
    const id = sim.create("build it", on("heron"));
    await sim.run(30 * MIN);
    sim.goesOffline("heron");
    await sim.run(10 * MIN);
    const view = sim.view();
    expect(sim.task(id).state).toBe("running");
    expect(view.tasks[0]!.live).toMatchObject({ state: "away", line: "heron has been offline since 10:30pm; the run may still be going there" });
    // Nobody can say it is being worked on, so neither the headline nor the machine does.
    expect(headline(view)).toEqual({ title: "Heron is offline.", detail: "build it may still be going there." });
    expect(machineLine(view).title).toBe("Waiting for heron");
    expect(deskOf(view).machine[0]!.item).toMatchObject({ live: "away", computer: { name: "heron" } });
    // It finished there two hours in, unheard: no stall, no second run, no failure made up for it.
    await sim.run(3 * HOUR);
    expect(sim.task(id).state).toBe("running");
    expect(sim.told).toEqual([]);
    sim.isBack("heron");
    await sim.run(2 * MIN);
    expect(sim.task(id)).toMatchObject({ state: "done", report: "Built and tested." });
    expect(sim.told.map((t) => t.state)).toEqual(["done"]);
    expect(sim.created).toHaveLength(1);
  });

  it("that restarted meanwhile and killed it, is picked up again there, in its own conversation", async () => {
    const sim = new Sim({ scripts: { "build it": [long] } });
    const id = sim.create("build it", on("heron"));
    await sim.run(30 * MIN);
    sim.goesOffline("heron");
    sim.restartsThere("heron");
    await sim.run(20 * MIN);
    sim.isBack("heron");
    await sim.run(3 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(sim.task(id).runs!.map((r) => r.resumes?.length ?? 0)).toEqual([1]);
    expect(sim.created).toHaveLength(1);
    expect(sim.readElsewhere).toBe(0);
  });

  it("that restarts and is back at once, is picked up again too", async () => {
    const sim = new Sim({ scripts: { "build it": [long] } });
    const id = sim.create("build it", on("heron"));
    await sim.run(30 * MIN);
    sim.restartsThere("heron");
    await sim.run(3 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(sim.task(id).runs!.map((r) => r.resumes?.length ?? 0)).toEqual([1]);
    expect(sim.created).toHaveLength(1);
  });

  it("can be stopped all the same: it ends there as soon as the computer is back", async () => {
    const sim = new Sim({ scripts: { "build it": [long] } });
    const id = sim.create("build it", on("heron"));
    await sim.run(10 * MIN);
    sim.goesOffline("heron");
    await sim.run(5 * MIN);
    expect(sim.view().tasks[0]!.controls).toMatchObject({ stop: true, pause: false, nudge: false });
    const r = await sim.runner.stop(id);
    expect(r).toEqual({ ok: true, message: "Stopped: build it. heron cannot be reached right now: if its run is still going there, hopkins ends it as soon as it is back." });
    expect(sim.task(id).state).toBe("cancelled");
    const [run] = sim.agentsOf(id);
    expect(run!.inTurn).toBe(true);
    // hopkins restarts in between: what it owes is not forgotten.
    sim.restartPlugin();
    await sim.run(5 * MIN);
    sim.isBack("heron");
    await sim.run(MIN);
    expect(run!.inTurn).toBe(false);
    expect(sim.task(id).state).toBe("cancelled");
    expect(sim.task(id).runs!.some((x) => x.stopOwed)).toBe(false);
  });

  it("keeps an answer from being lost: it says the computer is away, and passes the next one on", async () => {
    const sim = new Sim({ scripts: { "pick a slot": [[{ ask: "9am or 11am?" }, { echo: true }]] } });
    const id = sim.create("pick a slot", on("heron"));
    await sim.run(3 * MIN);
    expect(sim.task(id).state).toBe("needs-you");
    sim.goesOffline("heron");
    await sim.run(MIN);
    expect(await sim.runner.answer(id, "11am", "today")).toEqual({ ok: false, message: "heron cannot be reached right now, so your answer was not passed on. Answer again once it is back." });
    expect(sim.task(id).state).toBe("needs-you");
    sim.isBack("heron");
    await sim.run(MIN);
    expect((await sim.runner.answer(id, "11am", "today")).ok).toBe(true);
    await sim.run(MIN);
    expect(sim.task(id)).toMatchObject({ state: "done", report: "Got your answer: 11am" });
  });
});

describe("two computers", () => {
  it("a turn taken in a run there is followed as one here is", async () => {
    const sim = new Sim({ scripts: { "pick a slot": [[{ ask: "9am or 11am?" }, { work: 10 * MIN, every: 30_000 }, { report: "done", text: "Booked 11am." }]] } });
    const id = sim.create("pick a slot", on("heron"));
    await sim.run(3 * MIN);
    // They answer in the run itself, in that computer's Paseo.
    sim.userTypes(sim.agentsOf(id)[0]!.id, "11am");
    await sim.settle();
    expect(sim.task(id).state).toBe("running");
    await sim.run(12 * MIN);
    expect(sim.task(id)).toMatchObject({ state: "done", report: "Booked 11am." });
  });

  it("each have their own room: a heavy run on one holds nothing up on the other", async () => {
    const sim = new Sim({ config: { maxHeavyRuns: 1 }, scripts: { "build a": [long], "build b": [long], "build c": [long] } });
    const a = sim.create("build a", { ...on("heron"), weight: "heavy" });
    const b = sim.create("build b", { ...on("heron"), weight: "heavy" });
    const c = sim.create("build c", { weight: "heavy" });
    await sim.run(20 * MIN);
    expect([sim.task(a).state, sim.task(b).state, sim.task(c).state]).toEqual(["running", "scheduled", "running"]);
    expect(sim.view().tasks.find((t) => t.id === b)!.live).toMatchObject({ state: "queued" });
    await sim.run(5 * HOUR);
    expect([a, b, c].map((id) => sim.task(id).state)).toEqual(["done", "done", "done"]);
  });

  it("how busy hopkins's own is never holds up another", async () => {
    const sim = new Sim({ config: { minFreeMemoryPercent: 15 }, freeMemory: 5, scripts: { "build a": [quick], "build b": [quick] } });
    const there = sim.create("build a", { ...on("heron"), weight: "heavy" });
    const here = sim.create("build b", { weight: "heavy" });
    await sim.run(10 * MIN);
    expect([sim.task(there).state, sim.task(here).state]).toEqual(["done", "scheduled"]);
  });

  it("a sign-in that expired on one waits for that one, and names it", async () => {
    const script: Step[] = [{ work: MIN, every: 30_000 }, { signin: true }, { report: "done", text: "Checked." }];
    const sim = new Sim({ scripts: { "check there": [script], "check here": [[{ work: 30 * MIN, every: 30_000 }, { report: "done", text: "Checked here." }]] } });
    sim.signedOut.add("srv_heron");
    const there = sim.create("check there", on("heron"));
    const here = sim.create("check here");
    await sim.run(10 * MIN);
    expect(sim.task(there)).toMatchObject({ state: "needs-you", hold: { kind: "sign-in" } });
    expect(sim.task(there).hold!.step).toContain("heron");
    // A turn that ends well here proves nothing about the sign-in there.
    await sim.run(40 * MIN);
    expect(sim.task(here).state).toBe("done");
    expect(sim.task(there).state).toBe("needs-you");
    sim.signedOut.delete("srv_heron");
    await sim.runner.resumeNow(there);
    await sim.run(5 * MIN);
    expect(sim.task(there).state).toBe("done");
  });

  it("hopkins restarting leaves the runs on both at work, and starts nothing twice", async () => {
    const sim = new Sim({ scripts: { "build there": [long], "build here": [long] } });
    const there = sim.create("build there", on("heron"));
    const here = sim.create("build here");
    await sim.run(20 * MIN);
    sim.restartPlugin();
    await sim.run(20 * MIN);
    sim.goesOffline("heron");
    sim.restartPlugin();
    await sim.run(3 * HOUR);
    expect(sim.task(here).state).toBe("done");
    sim.isBack("heron");
    await sim.run(2 * MIN);
    expect(sim.task(there).state).toBe("done");
    expect(sim.created).toHaveLength(2);
    expect(sim.maxAliveSameTask).toBe(1);
  });

  it("a finished run's tab is closed on its own computer, when that can be reached", async () => {
    const sim = new Sim({ config: { closeDoneRunsAfterMs: 2 * MIN }, scripts: { "back up the laptop": [quick], "water the plants": [quick] } });
    const there = sim.create("back up the laptop", on("heron"));
    const here = sim.create("water the plants");
    await sim.run(5 * MIN);
    expect(sim.task(there).state).toBe("done");
    sim.goesOffline("heron");
    await sim.run(HOUR);
    // One computer away never keeps another one's tabs open.
    expect([sim.agentsOf(here)[0]!.archived, sim.agentsOf(there)[0]!.archived]).toEqual([true, false]);
    sim.isBack("heron");
    await sim.run(5 * MIN);
    expect(sim.agentsOf(there)[0]!).toMatchObject({ archived: true, archives: 1 });
  });

  it("an event from one computer never moves another one's run, whatever id it names", async () => {
    const sim = new Sim({ scripts: { "build it": [long] } });
    const id = sim.create("build it", on("heron"));
    await sim.run(10 * MIN);
    const agentId = sim.task(id).agentId!;
    expect(sim.runner.isTaskAgent(agentId, { computer: { id: "srv_heron", name: "" } })).toBe(true);
    expect(sim.runner.isTaskAgent(agentId)).toBe(false);
    expect(sim.runner.isTaskAgent(agentId, { computer: { id: "srv_other", name: "" } })).toBe(false);
  });

  it("say in Runs which one a run was on, and whose absence kept one from starting", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick], "water the plants": [quick] } });
    sim.create("back up the laptop", on("heron"));
    sim.create("water the plants");
    await sim.run(10 * MIN);
    const runs = buildRuns(sim.env.store, sim.env.config(), sim.now).runs;
    expect(runs.map((r) => [r.title, r.computer?.name ?? null]).sort()).toEqual([["back up the laptop", "heron"], ["water the plants", null]]);
    expect(runLine({ ...runs[0]!, state: "missed", absent: "heron" }).text).toBe("Didn't start: heron was offline at the time.");
    expect(runLine({ ...runs[0]!, state: "missed", absent: undefined }).text).toBe("Didn't start: hopkins was offline at the time.");
  });

  it("say so, once, when one is no longer connected to this Paseo at all", async () => {
    const sim = new Sim({ scripts: { "back up the laptop": [quick] } });
    sim.create("back up the laptop", on("heron"));
    sim.goesOffline("heron");
    sim.runner.absence = (id) => (id === "srv_heron" ? { since: sim.offline.get(id)!, gone: true } : null);
    await sim.run(HOUR);
    expect(sim.view().tasks[0]!.live!.line).toBe("Waiting for heron, which is no longer connected to this Paseo");
    expect(sim.notes).toEqual(['heron is no longer connected to this Paseo. Set to run there: "back up the laptop". hopkins carries on once it is connected again; if it is not coming back, they can cancel them on hopkins\'s Today screen.']);
  });
});

// --- recurring ---------------------------------------------------------------------------------

const ist = (iso: string) => zonedToInstant(parseLocalIso(iso)!, "Asia/Kolkata");
const at = (t: number) => new Date(t + 5.5 * HOUR).toISOString().slice(5, 16).replace("T", " ");
const TEXT = "sign-ins on heron";
const healthy: Step[] = [{ work: 3 * MIN, every: 30_000 }, { report: "done", text: "All healthy." }];

function series(scripts: Step[][], extra: Record<string, unknown> = {}, scope: "work" | "personal" = "work") {
  const sim = new Sim({ start: new Date(ist("2026-12-04T13:00")).toISOString(), scripts: { [TEXT]: scripts } });
  const r = sim.book.create({ text: TEXT, instructions: "Refresh only what expired.", repeat: "daily", at: ["01:30", "06:30", "11:30", "16:30", "21:30"], ...on("heron"), ...extra }, sim.source, scope);
  if (!r.ok) throw new Error(r.error);
  return { sim, id: r.series.id, confirmation: r.confirmation, starts: () => sim.created.map((c) => at(c.at)), row: () => sim.view().series!.find((s) => s.id === r.series.id)! };
}

describe("a recurring task on another computer", () => {
  it("runs there at each of its times, on one row that names it", async () => {
    const { sim, confirmation, starts, row } = series([healthy]);
    expect(confirmation).toContain("hopkins starts an agent on heron each time");
    await sim.run(24 * HOUR);
    expect(starts()).toEqual(["12-04 16:30", "12-04 21:30", "12-05 01:30", "12-05 06:30", "12-05 11:30"]);
    expect(new Set(where(sim))).toEqual(new Set(["srv_heron"]));
    expect(row().computer).toEqual({ id: "srv_heron", name: "heron" });
    expect(sim.maxAliveSameTask).toBe(1);
  });

  it("starts late within its grace, and skips a time that computer slept through, by name", async () => {
    const { sim, id, starts } = series([healthy]);
    await sim.run(3 * HOUR); // 4pm
    sim.goesOffline("heron");
    await sim.run(90 * MIN); // 5:30pm: an hour late is still fine
    sim.isBack("heron");
    await sim.run(5 * MIN);
    expect(starts()).toEqual(["12-04 17:30"]);
    sim.goesOffline("heron");
    await sim.run(9 * HOUR); // 2:35am: the 9:30pm run was skipped, the 1:30am one waits
    expect(sim.book.get(id)!.skips.map((k) => [at(k.at), k.why])).toEqual([["12-04 21:30", "heron was offline then"]]);
    expect(sim.view().tasks.filter((t) => t.state === "scheduled").map((t) => t.live?.line)).toEqual(["Waiting for heron, which has been offline since yesterday 5:35pm"]);
    sim.isBack("heron");
    await sim.run(MIN);
    expect(starts()).toEqual(["12-04 17:30", "12-05 02:35"]);
    // The skip is told with the next run, and the absence itself is not told a second time.
    expect(sim.notes.filter((n) => n.includes("skipped"))).toHaveLength(1);
    expect(sim.notes.filter((n) => n.includes("has been offline since"))).toHaveLength(0);
  });

  it("never runs two at once, also when the first is out of sight", async () => {
    const { sim, id, starts } = series([[{ work: 6 * HOUR, every: 60_000 }, { report: "done", text: "Slow, but healthy." }], healthy]);
    await sim.run(4 * HOUR); // 5pm: at work since 4:30pm
    sim.goesOffline("heron");
    await sim.run(5 * HOUR); // 10pm
    expect(sim.book.get(id)!.skips.map((k) => k.why)).toEqual(["heron was offline, with the previous run on it"]);
    sim.isBack("heron");
    await sim.run(5 * HOUR);
    expect(starts()).toEqual(["12-04 16:30", "12-05 01:30"]);
    expect(sim.maxAliveSameTask).toBe(1);
  });

  it("asked for three runs, gets three, however many times its computer slept through", async () => {
    const { sim, id, starts } = series([healthy], { repeat: { every: "day", count: 3 }, at: undefined, when: "2026-12-04T16:30" });
    sim.goesOffline("heron");
    await sim.run(28 * HOUR); // the 4th's was skipped; the 5th's waits
    sim.isBack("heron");
    await sim.run(72 * HOUR);
    expect(starts()).toEqual(["12-05 17:00", "12-06 16:30", "12-07 16:30"]);
    expect(sim.book.get(id)).toMatchObject({ state: "ended", runs: 3 });
  });

  it("counts a last time that never started as not run, and tries the next one", async () => {
    const { sim, id, starts } = series([healthy], { repeat: { every: "day", count: 1 }, at: undefined, when: "2026-12-04T16:30" });
    sim.goesOffline("heron");
    await sim.run(6 * HOUR);
    expect(sim.book.get(id)).toMatchObject({ state: "active", runs: 0 });
    sim.isBack("heron");
    await sim.run(24 * HOUR);
    expect(starts()).toEqual(["12-05 16:30"]);
    expect(sim.book.get(id)!.state).toBe("ended");
  });

  it("is apart from the same task on another computer, and from the one here", async () => {
    const { sim } = series([healthy], {}, "personal");
    const again = sim.book.create({ text: TEXT, instructions: "Refresh only what expired.", repeat: "daily", at: ["01:30", "06:30", "11:30", "16:30", "21:30"], ...on("heron") }, sim.source, "personal");
    expect(again).toMatchObject({ ok: true, duplicate: true });
    const here = sim.book.create({ text: TEXT, instructions: "Refresh only what expired.", repeat: "daily", at: ["01:30", "06:30", "11:30", "16:30", "21:30"] }, sim.source, "personal");
    expect(here.ok && !here.duplicate).toBe(true);
    const other = sim.book.create({ text: TEXT, instructions: "Refresh only what expired.", repeat: "daily", at: ["01:30", "06:30", "11:30", "16:30", "21:30"], ...on("egret") }, sim.source, "personal");
    expect(other.ok && !other.duplicate).toBe(true);
    expect(sim.book.list()).toHaveLength(3);
  });
});
