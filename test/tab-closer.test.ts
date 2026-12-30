// A done task's runs close their tabs (archived in Paseo, never deleted) once the report has
// reached the user, after a grace period; everything that may still matter stays open. Proven on
// the simulated Paseo (test/sim.ts) with an accelerated clock, plus the rules on their own.
//
// What started it (30 Nov 2026): every finished run stayed a tab, and the "personal" workspace
// held 126 of them.

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildRuns } from "../server/runs";
import { closeDueAt, deliveredAt, FOCUS_HOLD_MS, hopkinsWrote, ownSentAt, TYPED_SLACK_MS, typedAt, verdict, whoseMessages } from "../server/tab-closer";
import { PaseoTaskPort, type RunView } from "../server/task-port";
import type { Delivery, RunRecord, Task } from "../shared/model";
import { focusedTask, runLine } from "../shared/runs";
import { soon } from "./helpers";
import { HOUR, MIN, Sim, type Step } from "./sim";

vi.setConfig({ testTimeout: 120_000 });

const GRACE = 60_000;
const on = { closeDoneRunsAfterMs: GRACE };
const quick = (text: string): Step[] => [{ work: 5 * MIN, every: MIN }, { report: "done", text }];

function closedLog(sim: Sim): { action: string; task: string; run: string; why: string; title: string }[] {
  const file = path.join(sim.env.dir, "closed-runs.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Runs the sim until the task is done (and no further), and returns when that was; 0 if it never was. */
async function untilDone(sim: Sim, id: string, max = 2 * HOUR): Promise<number> {
  const end = sim.now + max;
  while (sim.now < end) {
    await sim.run(5_000, 5_000);
    if (sim.task(id).state === "done") return sim.now;
  }
  return 0;
}

describe("a done run's tab", () => {
  it("closes after the grace period that follows its report reaching the user, and not before", async () => {
    const sim = new Sim({ config: on, scripts: { "renew the domain": [quick("Renewed.")] } });
    const id = sim.create("renew the domain");
    const agent = () => sim.agentsOf(id)[0]!;
    let doneAt = 0;
    let closedAt = 0;
    await sim.run(30 * MIN, 5_000, () => {
      if (!doneAt && sim.task(id).state === "done") doneAt = sim.now;
      if (!closedAt && agent()?.archived) closedAt = sim.now;
    });
    expect(doneAt).toBeGreaterThan(0);
    // Delivered 5 s after it was done; closed the first look after delivery + 60 s.
    expect(closedAt - doneAt).toBeGreaterThanOrEqual(5_000 + GRACE);
    expect(closedAt - doneAt).toBeLessThanOrEqual(5_000 + GRACE + 15_000);
    expect(agent().archives).toBe(1);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "done" });
    // Logged, with its task, run and why.
    expect(closedLog(sim)).toEqual([expect.objectContaining({ action: "closed", task: id, run: agent().id, title: "renew the domain", why: "its work is done and its report reached you" })]);
    // Still in Runs, with its state and the run to open.
    const run = buildRuns(sim.env.store, sim.env.config(), sim.now).runs.find((r) => r.id === id)!;
    expect(run).toMatchObject({ state: "done", agentId: agent().id, report: "Renewed." });
  });

  it("waits for a report still on its way (quiet hours hold it), then closes after the grace", async () => {
    const sim = new Sim({ config: on, deliveryMs: 3 * HOUR, scripts: { "tidy the photos": [quick("Tidied.")] } });
    const id = sim.create("tidy the photos");
    const doneAt = await untilDone(sim, id, 30 * MIN);
    expect(doneAt).toBeGreaterThan(0);
    await sim.run(2 * HOUR);
    expect(sim.agentsOf(id)[0]!.archived).toBe(false);
    await sim.run(1.5 * HOUR);
    expect(sim.agentsOf(id)[0]!.archived).toBe(true);
  });

  it("closes with no grace at all when it is set to 0 (still after the report)", async () => {
    const sim = new Sim({ config: { closeDoneRunsAfterMs: 0 }, scripts: { "check the backup": [quick("Fine.")] } });
    const id = sim.create("check the backup");
    const doneAt = await untilDone(sim, id, 10 * MIN);
    let closedAt = 0;
    await sim.run(5 * MIN, 5_000, () => {
      if (!closedAt && sim.agentsOf(id)[0]!.archived) closedAt = sim.now;
    });
    expect(closedAt).toBeGreaterThan(0);
    expect(closedAt - doneAt).toBeLessThanOrEqual(5_000 + 15_000 + 5_000);
  });
});

describe("what never closes", () => {
  it("a run that needs you, one that didn't work, and one still working", async () => {
    const sim = new Sim({
      config: on,
      scripts: {
        "merge the PR": [[{ work: 5 * MIN, every: MIN }, { ask: "Merge PR #12 now?" }]],
        "flaky deploy": [[{ work: 5 * MIN, every: MIN }, { report: "failed", text: "The deploy failed: the registry is down." }]],
        "long render": [[{ work: 10 * HOUR, every: 5 * MIN }, { report: "done", text: "Rendered." }]],
        "done beside them": [quick("Done.")],
      },
    });
    const asks = sim.create("merge the PR");
    const fails = sim.create("flaky deploy");
    const works = sim.create("long render");
    const done = sim.create("done beside them");
    await sim.run(3 * HOUR);
    expect(sim.task(asks).state).toBe("needs-you");
    expect(sim.task(works).state).toBe("running");
    for (const id of [asks, fails, works]) for (const a of sim.agentsOf(id)) expect(a.archived).toBe(false);
    // The closer was at work all along: the done one beside them closed.
    expect(sim.agentsOf(done)[0]!.archived).toBe(true);
    expect(closedLog(sim).map((e) => e.task)).toEqual([done]);
  });

  it("a run you typed into: it is yours, stays open for good, and Runs says so", async () => {
    const sim = new Sim({ config: on, scripts: { "draft the newsletter": [[{ work: 20 * MIN, every: MIN }, { report: "done", text: "Drafted." }]] } });
    const id = sim.create("draft the newsletter");
    await sim.run(10 * MIN);
    const agent = sim.agentsOf(id)[0]!;
    sim.userTypes(agent.id, "also add the photo from Sunday");
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
    expect(sim.task(id).runs![0]!.typedAt).toBeGreaterThan(0);
    const run = buildRuns(sim.env.store, sim.env.config(), sim.now).runs.find((r) => r.id === id)!;
    expect(run.yours).toBe(true);
    expect(runLine(run).text).toBe("You took it over · Drafted.");
    // Kept is final: a reload and hours later, still open.
    sim.restartPlugin();
    await sim.run(HOUR);
    expect(agent.archived).toBe(false);
    expect(closedLog(sim)).toEqual([expect.objectContaining({ action: "kept", why: "yours" })]);
  });

  it("a run you typed into, even when hopkins sent it something after (Paseo keeps only the latest message's time)", async () => {
    // You add a word while it works; then its process dies and hopkins picks it up again with a
    // message of its own, the run's latest; then it reports done.
    const sim = new Sim({ config: on, scripts: { "book the table": [[{ work: 10 * MIN, every: MIN }, { die: true }, { work: 5 * MIN, every: MIN }, { report: "done", text: "Booked for Friday." }]] } });
    const id = sim.create("book the table");
    await sim.run(5 * MIN);
    const agent = sim.agentsOf(id)[0]!;
    sim.userTypes(agent.id, "Friday, please");
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(agent.told).toHaveLength(3); // the brief, yours, and hopkins's pick-up, last
    expect(agent.lastUserMessageAt).toBeGreaterThan(sim.task(id).runs![0]!.typedAt!);
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
  });

  it("a run you typed into seconds after it started (too soon for the times to tell): its messages tell", async () => {
    const sim = new Sim({ config: on, scripts: { "plan the trip": [[{ work: 20 * MIN, every: MIN }, { report: "done", text: "Planned." }]] } });
    const id = sim.create("plan the trip");
    await sim.run(75_000, 5_000); // it started at 1 minute
    const agent = sim.agentsOf(id)[0]!;
    sim.userTypes(agent.id, "and book the hotel near the station");
    expect(agent.lastUserMessageAt! - sim.task(id).runs![0]!.startedAt).toBeLessThan(TYPED_SLACK_MS);
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
  });

  it("an answer you gave through hopkins keeps the run hopkins's: it closes when done", async () => {
    const sim = new Sim({ config: on, scripts: { "pick the hotel": [[{ work: 2 * MIN, every: MIN }, { ask: "The Tamarind or the Palm?" }, { echo: true }]] } });
    const id = sim.create("pick the hotel");
    await sim.run(10 * MIN);
    expect(sim.task(id).state).toBe("needs-you");
    const r = await sim.runner.answer(id, "The Palm", "thread");
    expect(r.ok).toBe(true);
    await sim.run(30 * MIN);
    expect(sim.task(id).state).toBe("done");
    expect(sim.agentsOf(id)[0]!.archived).toBe(true);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "done" });
  });

  it("a run hopkins nudged (it stopped without its report) is still hopkins's: it closes when done", async () => {
    const sim = new Sim({ config: on, scripts: { "renew the car insurance": [[{ work: 10 * MIN, every: MIN }, { say: "I think that's it." }, { report: "done", text: "Renewed till 2027." }]] } });
    const id = sim.create("renew the car insurance");
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    const agent = sim.agentsOf(id)[0]!;
    expect(agent.told).toHaveLength(2); // the brief and hopkins's "how did it go", the latest message
    expect(agent.lastUserMessageAt! - sim.task(id).runs![0]!.startedAt).toBeGreaterThan(TYPED_SLACK_MS);
    expect(agent.archived).toBe(true);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "done" });
  });

  it("a run in view: held while it is, and for two minutes after", async () => {
    const sim = new Sim({ config: on, scripts: { "read the report": [quick("Read.")] } });
    const id = sim.create("read the report");
    const doneAt = await untilDone(sim, id, 10 * MIN);
    // The app reports it in view every 30 s for 5 minutes (someone reading the run's last words).
    let closedAt = 0;
    const until = doneAt + 5 * MIN;
    await sim.run(12 * MIN, 5_000, () => {
      if (sim.now <= until && sim.now % 30_000 === 0) sim.closer.noteFocus(id);
      if (!closedAt && sim.agentsOf(id)[0]!.archived) closedAt = sim.now;
    });
    expect(closedAt).toBeGreaterThanOrEqual(until + FOCUS_HOLD_MS - 30_000);
    expect(closedAt).toBeLessThanOrEqual(until + FOCUS_HOLD_MS + 75_000);
  });

  it("a run that comes into view while hopkins is looking at it is not closed", async () => {
    const sim = new Sim({ config: on, scripts: { "peek race": [quick("Done.")] } });
    const id = sim.create("peek race");
    expect(await untilDone(sim, id, 10 * MIN)).toBeGreaterThan(0);
    // The app reports the run in view at the moment hopkins asks Paseo about it.
    const peek = sim.port.peek!;
    sim.port.peek = async (agentId) => {
      sim.closer.noteFocus(id);
      return peek(agentId);
    };
    await sim.run(3 * MIN, 5_000);
    expect(sim.agentsOf(id)[0]!.archived).toBe(false);
    sim.port.peek = peek;
    await sim.run(5 * MIN, 5_000);
    expect(sim.agentsOf(id)[0]!.archived).toBe(true);
  });

  it("a task marked keepOpen, and nothing at all when closing is off", async () => {
    const sim = new Sim({ config: on, scripts: { "keep me": [quick("Kept.")], "plain one": [quick("Done.")] } });
    const kept = sim.create("keep me", { keepOpen: true });
    const plainBeside = sim.create("plain one");
    expect(sim.task(kept).keepOpen).toBe(true);
    await sim.run(HOUR);
    expect(sim.agentsOf(kept)[0]!.archived).toBe(false);
    expect(sim.agentsOf(plainBeside)[0]!.archived).toBe(true);

    const off = new Sim({ config: { closeDoneRunsAfterMs: null }, scripts: { "plain one": [quick("Done.")] } });
    const plain = off.create("plain one");
    await off.run(HOUR);
    expect(off.task(plain).state).toBe("done");
    expect(off.agentsOf(plain)[0]!.archived).toBe(false);
    expect(off.peeks).toBe(0);
  });

  it("a run Paseo does not list as this task's (labels), never by its name", async () => {
    const sim = new Sim({ config: on, scripts: { "label check": [quick("Done.")] } });
    const id = sim.create("label check");
    await sim.run(3 * MIN);
    const agent = sim.agentsOf(id)[0]!;
    agent.labels = { "hopkins.role": "task", "hopkins.task": "t_someother" };
    await sim.run(HOUR);
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "not-hopkins" });
  });

  it("a run waiting on a permission after its report: closed only once that is answered", async () => {
    const sim = new Sim({ config: on, scripts: { "tidy downloads": [quick("Tidied.")] } });
    const id = sim.create("tidy downloads");
    await untilDone(sim, id, 10 * MIN);
    const agent = sim.agentsOf(id)[0]!;
    agent.permissions = 1;
    await sim.run(10 * MIN);
    expect(agent.archived).toBe(false);
    agent.permissions = 0;
    await sim.run(3 * MIN);
    expect(agent.archived).toBe(true);
  });

  it("tasks done before closing came in: left alone (the one-time tidy is for those)", async () => {
    const sim = new Sim({ config: { closeDoneRunsAfterMs: null }, scripts: { "old one": [quick("Old.")] } });
    const id = sim.create("old one");
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    // The release that closes tabs arrives: the state file has no mark yet (as 0.5.0's has none),
    // so its first start sets it, after this task was done.
    sim.env.store.save();
    const file = path.join(sim.env.dir, "state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    delete state.supervisor.closeRunsSince;
    fs.writeFileSync(file, JSON.stringify(state));
    sim.env.setConfig(on);
    sim.restartPlugin();
    const after = sim.create("old one");
    await sim.run(HOUR);
    expect(sim.agentsOf(id)[0]!.archived).toBe(false);
    // One done after it came in closes.
    expect(sim.agentsOf(after).at(-1)!.archived).toBe(true);
  });

  it("turned off, then on again: what was done meanwhile stays open; what is done after closes", async () => {
    const sim = new Sim({ config: on, scripts: { "while off": [quick("Done.")], "once on": [quick("Done.")] } });
    await sim.run(3 * MIN);
    sim.env.setConfig({ closeDoneRunsAfterMs: null });
    const meanwhile = sim.create("while off");
    await sim.run(HOUR);
    expect(sim.task(meanwhile).state).toBe("done");
    sim.env.setConfig(on);
    const later = sim.create("once on");
    await sim.run(HOUR);
    expect(sim.agentsOf(meanwhile)[0]!.archived).toBe(false);
    expect(sim.agentsOf(later)[0]!.archived).toBe(true);
  });
});

describe("retries and resumes", () => {
  it("closes every try of a task once its last run is done: the earlier ones as superseded", async () => {
    const sim = new Sim({
      config: on,
      scripts: {
        "sync the calendar": [
          [{ work: 2 * MIN, every: MIN }, { error: "Could not find the calendar file calendar.ics" }],
          [{ work: 5 * MIN, every: MIN }, { report: "done", text: "Synced." }],
        ],
      },
    });
    const id = sim.create("sync the calendar");
    await sim.run(3 * HOUR);
    expect(sim.task(id).state).toBe("done");
    const agents = sim.agentsOf(id);
    expect(agents.length).toBeGreaterThanOrEqual(2);
    for (const a of agents) expect(a.archived).toBe(true);
    const runs = sim.task(id).runs!;
    expect(runs.at(-1)).toMatchObject({ closed: "done" });
    expect(runs.slice(0, -1).every((r) => r.closed === "superseded")).toBe(true);
    // Runs still opens each of them: the last try, and the earlier ones under it.
    const row = buildRuns(sim.env.store, sim.env.config(), sim.now).runs.find((r) => r.id === id)!;
    expect(row.agentId).toBe(agents.at(-1)!.id);
    expect(row.tries?.map((t) => t.agentId)).toEqual(agents.slice(0, -1).map((a) => a.id));
    expect(row.tries?.[0]?.time).toMatch(/\d(am|pm)$/);
  });

  it("an earlier try you typed into stays, while the rest close", async () => {
    const sim = new Sim({
      config: on,
      scripts: {
        "fix the printer": [
          [{ work: 2 * MIN, every: MIN }, { error: "Could not find the printer's settings page" }],
          [{ work: 30 * MIN, every: MIN }, { report: "done", text: "Fixed." }],
        ],
      },
    });
    const id = sim.create("fix the printer");
    // The first try fails; the retry (15 minutes later) is at work when you look at the first one.
    await sim.run(30 * MIN);
    expect(sim.agentsOf(id)).toHaveLength(2);
    const first = sim.agentsOf(id)[0]!;
    sim.userTypes(first.id, "what went wrong?");
    await sim.run(3 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(first.archived).toBe(false);
    for (const a of sim.agentsOf(id).slice(1)) expect(a.archived).toBe(true);
  });

  it("a run picked up again after dying (same conversation) closes once, when done", async () => {
    const sim = new Sim({ config: on, scripts: { "migrate the db": [[{ work: 10 * MIN, every: MIN }, { die: true }, { work: 10 * MIN, every: MIN }, { report: "done", text: "Migrated." }]] } });
    const id = sim.create("migrate the db");
    await sim.run(2 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(sim.created).toHaveLength(1);
    const agent = sim.agentsOf(id)[0]!;
    expect(agent.told.length).toBe(2); // the brief and hopkins's resume: not a message of the user's
    expect(agent.archived).toBe(true);
    expect(agent.archives).toBe(1);
  });
});

describe("found in review", () => {
  it("an earlier try you took over is not closed when your message is buried deep in its conversation", async () => {
    // Paseo is read a page at a time; this run's message is more pages back than hopkins reads.
    const sim = new Sim({
      config: on,
      pageRows: 20,
      maxPages: 3,
      scripts: {
        "fix the scanner": [
          [{ work: 2 * MIN, every: MIN }, { error: "Could not find the scanner's settings page" }, { work: 40 * MIN, every: 10_000 }, { say: "Fixed it here too." }],
          [{ work: 60 * MIN, every: MIN }, { report: "done", text: "Fixed." }],
        ],
      },
    });
    const id = sim.create("fix the scanner");
    await sim.run(30 * MIN);
    expect(sim.agentsOf(id)).toHaveLength(2);
    const first = sim.agentsOf(id)[0]!;
    sim.userTypes(first.id, "what went wrong? fix it");
    await sim.run(2 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(first.rows.length).toBeGreaterThan(3 * 20 + 10);
    expect(first.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
    expect(sim.agentsOf(id)[1]!.archived).toBe(true);
  });

  it("a message that arrives while hopkins decides is not cut short", async () => {
    const sim = new Sim({ config: on, scripts: { "late word": [[{ work: 5 * MIN, every: MIN }, { report: "done", text: "Done." }]] } });
    const id = sim.create("late word");
    expect(await untilDone(sim, id, 10 * MIN)).toBeGreaterThan(0);
    const agent = sim.agentsOf(id)[0]!;
    const peek = sim.port.peek!;
    let armed = true;
    sim.port.peek = async (agentId) => {
      const view = await peek(agentId);
      // Their message lands just after hopkins's first look (that look is stale now).
      if (armed && agentId === agent.id) {
        armed = false;
        sim.userTypes(agent.id, "one more thing: add the receipt");
      }
      return view;
    };
    await sim.run(HOUR);
    expect(armed).toBe(false);
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
  });

  it("a run whose own child agent is still at work is not closed (Paseo would archive the child too)", async () => {
    const sim = new Sim({ config: on, scripts: { "with a helper": [quick("Done.")] } });
    const id = sim.create("with a helper");
    expect(await untilDone(sim, id, 10 * MIN)).toBeGreaterThan(0);
    const agent = sim.agentsOf(id)[0]!;
    sim.children.set(agent.id, 1);
    await sim.run(10 * MIN);
    expect(agent.archived).toBe(false);
    sim.children.set(agent.id, 0);
    await sim.run(3 * MIN);
    expect(agent.archived).toBe(true);
  });

  it("the 14-day archiver leaves a run you took over open, too", async () => {
    const sim = new Sim({ config: { ...on, archiveRunsAfterMs: 30 * MIN }, scripts: { "my run now": [[{ work: 20 * MIN, every: MIN }, { report: "done", text: "Done." }]], "plain": [quick("Done.")] } });
    const id = sim.create("my run now");
    const plain = sim.create("plain");
    await sim.run(10 * MIN);
    sim.userTypes(sim.agentsOf(id)[0]!.id, "I'll take it from here");
    await sim.run(4 * HOUR);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
    expect(sim.agentsOf(id)[0]!.archived).toBe(false);
    expect(sim.agentsOf(plain)[0]!.archived).toBe(true);
  });

  it("a run this hopkins never saw at work is never loaded to read its messages: the times decide", async () => {
    const sim = new Sim({
      config: on,
      scripts: {
        "quick fail then fix": [
          [{ work: 30_000, every: 10_000 }, { error: "Could not find the config file" }],
          [{ work: 10 * MIN, every: MIN }, { report: "done", text: "Fixed." }],
        ],
      },
    });
    const id = sim.create("quick fail then fix");
    await sim.run(3 * MIN);
    // Its first try was recorded by the release before (no "last checked" mark on it) ...
    const before = sim.task(id);
    sim.env.store.putTask({ ...before, runs: before.runs!.map((r, i) => (i === 0 ? { ...r, seenUserAt: undefined } : r)) });
    sim.env.store.save();
    // ... then hopkins reloads and the daemon restarts: that try is unloaded and unknown to this hopkins.
    sim.restartPlugin();
    sim.restartDaemon();
    await sim.run(30_000, 5_000);
    sim.reconnect();
    await sim.run(2 * HOUR);
    expect(sim.task(id).state).toBe("done");
    const [first] = sim.agentsOf(id);
    expect(sim.task(id).runs![0]!.seenUserAt).toBeUndefined();
    expect(first!.archived).toBe(true);
    expect(sim.timelineLoads).toBe(0);
  });

  it("the same when only the daemon restarted (hopkins stayed up): runs seen before are not readable after", async () => {
    const sim = new Sim({
      config: on,
      scripts: {
        "fail then fix again": [
          [{ work: 30_000, every: 10_000 }, { error: "Could not find the config file" }],
          [{ work: 10 * MIN, every: MIN }, { report: "done", text: "Fixed." }],
        ],
      },
    });
    const id = sim.create("fail then fix again");
    await sim.run(3 * MIN);
    const before = sim.task(id);
    sim.env.store.putTask({ ...before, runs: before.runs!.map((r, i) => (i === 0 ? { ...r, seenUserAt: undefined } : r)) });
    sim.env.store.save();
    sim.restartDaemon();
    await sim.run(30_000, 5_000);
    sim.reconnect();
    await sim.run(2 * HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(sim.agentsOf(id)[0]!.archived).toBe(true);
    expect(sim.timelineLoads).toBe(0);
  });

  it("a read that fails is tried again, not guessed", async () => {
    const T0 = Date.parse("2026-11-30T06:00:00Z");
    const task = { id: "t_r", agentId: "a1", runs: [{ agentId: "a1", startedAt: T0, how: "first", seenUserAt: T0 }] } as unknown as Task;
    const view = { ...idleView(), lastUserMessageAt: T0 + 30_000 };
    const failing = { userMessages: async () => { throw new Error("timed out reading a run's messages"); } } as never;
    expect(await whoseMessages(task, task.runs![0]!, view, failing, true)).toBe("retry");
    // Not readable (not loaded): the times decide, with no read at all.
    expect(await whoseMessages(task, task.runs![0]!, view, failing, false)).toBeNull();
  });
});

describe("reading a run's messages (round 2)", () => {
  /** A fake Paseo timeline of `rows` rows (one every second), user messages at the given rows, paged as Paseo does. */
  function fakePort(rows: number, users: Record<number, { id: string; text: string }>, start = Date.parse("2026-11-30T06:00:00Z")) {
    const calls: unknown[] = [];
    const entry = (seq: number) => ({ item: users[seq] ? { type: "user_message", text: users[seq]!.text, messageId: users[seq]!.id } : { type: "tool_call" }, timestamp: new Date(start + seq * 1_000).toISOString(), seqStart: seq, seqEnd: seq });
    const refetch = async (o: { direction: string; limit: number; cursor?: { seq: number } }) => {
      calls.push(o);
      const end = o.direction === "tail" ? rows : o.cursor!.seq;
      const from = Math.max(0, end - o.limit);
      const entries = Array.from({ length: end - from }, (_, i) => entry(from + i));
      return { entries, startCursor: entries.length ? { epoch: "e1", seq: from } : null, hasOlder: from > 0 };
    };
    const list = async (o: { filter: { labels: Record<string, string> } }) => ({
      entries: [
        { agent: { status: "running", labels: { "paseo.parent-agent-id": o.filter.labels["paseo.parent-agent-id"] } } },
        { agent: { status: "idle", labels: { "paseo.parent-agent-id": o.filter.labels["paseo.parent-agent-id"] } } },
        { agent: { status: "running", labels: { "paseo.parent-agent-id": "someone-else" } } },
      ],
    });
    const api = { agents: { ref: () => ({ timeline: { refetch } }), list } };
    return { port: new PaseoTaskPort({ api } as never), calls, at: (seq: number) => start + seq * 1_000 };
  }

  it("pages back through Paseo's timeline to the last check, and no further", async () => {
    const { port, calls, at } = fakePort(1_000, { 450: { id: "u-1", text: "fix it too" } });
    const read = await port.userMessages("a1", at(400));
    expect(read.complete).toBe(true);
    expect(read.messages).toEqual([{ id: "u-1", text: "fix it too", at: at(450) }]);
    // tail (800–999), then before 800 (600–799), then before 600 (400–599): it reached the check.
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({ direction: "before", cursor: { seq: 800 } });
  });

  it("says when it could not reach back (a very long run), and stops at the start", async () => {
    const long = fakePort(6_000, {});
    expect((await long.port.userMessages("a1", 0)).complete).toBe(false);
    expect(long.calls).toHaveLength(25);
    const short = fakePort(150, { 3: { id: "x", text: "hopkins started this conversation to do something" } });
    const read = await short.port.userMessages("a1", 0);
    expect(read).toMatchObject({ complete: true, messages: [{ id: "x" }] });
    expect(short.calls).toHaveLength(1);
  });

  it("counts only its own children at work", async () => {
    expect(await fakePort(1, {}).port.childrenAtWork("a1")).toBe(1);
  });

  it("an archived (closed) run is never read: that would load it", async () => {
    const T0 = Date.parse("2026-11-30T06:00:00Z");
    const task = { id: "t_a", agentId: "a1", runs: [{ agentId: "a1", startedAt: T0, how: "first", seenUserAt: T0 }] } as unknown as Task;
    let reads = 0;
    const port = { userMessages: async () => { reads += 1; return { messages: [], complete: true }; } } as never;
    await whoseMessages(task, task.runs![0]!, { ...idleView(), archived: true, lastUserMessageAt: T0 + 30_000 }, port, true);
    expect(reads).toBe(0);
    await whoseMessages(task, task.runs![0]!, { ...idleView(), archived: false, lastUserMessageAt: T0 + 30_000 }, port, true);
    expect(reads).toBe(1);
  });

  it("an incomplete read still moves the check on (the times judged it), so the next look does not read it all again", async () => {
    const T0 = Date.parse("2026-11-30T06:00:00Z");
    const task = { id: "t_r", agentId: "a1", runs: [{ agentId: "a1", startedAt: T0, how: "first", sentAt: T0 + HOUR }] } as unknown as Task;
    const view = { ...idleView(), lastUserMessageAt: T0 + HOUR + 20_000 };
    const incomplete = { userMessages: async () => ({ messages: [], complete: false }) } as never;
    expect(await whoseMessages(task, task.runs![0]!, view, incomplete, true)).toEqual({ seenUserAt: T0 + HOUR + 20_000 });
  });

  it("a message typed seconds after one of hopkins's, many pages back, is found by reading (the times would miss it)", async () => {
    const sim = new Sim({
      config: on,
      pageRows: 20,
      scripts: { "rebuild the index": [[{ work: 2 * MIN, every: MIN }, { die: true }, { work: 20 * MIN, every: 2_000 }, { report: "done", text: "Rebuilt." }]] },
    });
    const id = sim.create("rebuild the index");
    // It dies at 3 minutes; hopkins picks it up again a minute later with its own message ...
    const end = sim.now + 10 * MIN;
    while ((sim.agentsOf(id)[0]?.told.length ?? 0) < 2 && sim.now < end) await sim.run(5_000, 5_000);
    const agent = sim.agentsOf(id)[0]!;
    expect(agent.told).toHaveLength(2);
    // ... and the user adds a word seconds later, while it works on (many rows follow).
    sim.userTypes(agent.id, "use the new schema");
    const own = sim.task(id).runs![0]!.sentAt!;
    expect(agent.lastUserMessageAt! - own).toBeLessThan(TYPED_SLACK_MS);
    await sim.run(HOUR);
    expect(sim.task(id).state).toBe("done");
    expect(sim.reads).toBeGreaterThan(0);
    expect(sim.task(id).runs![0]).toMatchObject({ kept: "yours" });
    expect(agent.archived).toBe(false);
  });

  it("reads that keep failing give way to the times after a few minutes, rather than holding the tab for ever", async () => {
    const sim = new Sim({ config: on, scripts: { "nudged then done": [[{ work: 5 * MIN, every: MIN }, { say: "I think that's it." }, { report: "done", text: "Done." }]] } });
    sim.port.userMessages = async () => {
      throw new Error("timed out reading a run's messages");
    };
    const id = sim.create("nudged then done");
    const doneAt = await untilDone(sim, id, 30 * MIN);
    let closedAt = 0;
    await sim.run(30 * MIN, 15_000, () => {
      if (!closedAt && sim.agentsOf(id)[0]!.archived) closedAt = sim.now;
    });
    expect(closedAt).toBeGreaterThan(0);
    expect(closedAt - doneAt).toBeGreaterThanOrEqual(GRACE + 4 * MIN);
  });
});

describe("robust", () => {
  it("idempotent: a tab already closed is recorded, not closed again; later passes do nothing", async () => {
    const sim = new Sim({ config: on, scripts: { "already closed": [quick("Done.")] } });
    const id = sim.create("already closed");
    await untilDone(sim, id, 10 * MIN);
    const agent = sim.agentsOf(id)[0]!;
    agent.archived = true; // the user closed it themselves
    await sim.run(10 * MIN);
    expect(agent.archives).toBe(0);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "already" });
    const peeks = sim.peeks;
    await sim.run(HOUR);
    expect(sim.peeks).toBe(peeks);
  });

  it("restart-safe: a reload neither closes again nor forgets; a run reopened by the user is never closed again", async () => {
    const sim = new Sim({ config: on, scripts: { "reload me": [quick("Done.")] } });
    const id = sim.create("reload me");
    await sim.run(HOUR);
    const agent = sim.agentsOf(id)[0]!;
    expect(agent.archives).toBe(1);
    // They open it from Runs and unarchive it to read it in a tab again.
    agent.archived = false;
    sim.restartPlugin();
    await sim.run(2 * HOUR);
    expect(agent.archives).toBe(1);
    expect(agent.archived).toBe(false);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "done" });
    expect(closedLog(sim).filter((e) => e.action === "closed")).toHaveLength(1);
  });

  it("restart-safe: a reload between the report and the close waits two minutes (apps report what is in view), then closes once", async () => {
    const sim = new Sim({ config: on, scripts: { "reload in between": [quick("Done.")] } });
    const id = sim.create("reload in between");
    expect(await untilDone(sim, id, 10 * MIN)).toBeGreaterThan(0);
    await sim.run(10_000, 5_000);
    expect(sim.agentsOf(id)[0]!.archived).toBe(false);
    sim.restartPlugin();
    const restartAt = sim.now;
    let closedAt = 0;
    await sim.run(10 * MIN, 5_000, () => {
      if (!closedAt && sim.agentsOf(id)[0]!.archived) closedAt = sim.now;
    });
    expect(closedAt - restartAt).toBeGreaterThanOrEqual(FOCUS_HOLD_MS);
    expect(sim.agentsOf(id)[0]!.archives).toBe(1);
    expect(sim.task(id).runs![0]).toMatchObject({ closed: "done" });
  });

  it("never loads a run to read its messages: after a daemon restart, a done run closes from Paseo's record alone", async () => {
    const sim = new Sim({ config: on, scripts: { "restart under it": [quick("Done.")] } });
    const id = sim.create("restart under it");
    expect(await untilDone(sim, id, 10 * MIN)).toBeGreaterThan(0);
    sim.restartDaemon();
    await sim.run(30_000, 5_000);
    sim.reconnect();
    await sim.run(10 * MIN);
    expect(sim.agentsOf(id)[0]!.archived).toBe(true);
    expect(sim.timelineLoads).toBe(0);
  });

  it("the hopkins conversation is never a candidate, even labelled as a run", () => {
    const task = { id: "t_1", agentId: "thread-agent", runs: [{ agentId: "thread-agent", startedAt: 0, how: "first" }] } as unknown as Task;
    expect(verdict(task, task.runs![0]!, { ...idleView(), labels: { "hopkins.role": "thread" } }, "thread-agent")).toEqual({ kind: "keep", why: "not-hopkins" });
    expect(verdict(task, task.runs![0]!, { ...idleView(), labels: { "hopkins.role": "task", "hopkins.task": "t_1" } }, "thread-agent")).toEqual({ kind: "keep", why: "not-hopkins" });
  });
});

describe("the rules on their own", () => {
  const T = Date.parse("2026-11-30T06:00:00Z");
  const task = (over: Partial<Task> = {}): Task =>
    ({ id: "t_abc", text: "x", state: "done", agentId: "a2", finishedAt: T, updatedAt: T, createdAt: T - HOUR, runs: [{ agentId: "a1", startedAt: T - HOUR, how: "first" }, { agentId: "a2", startedAt: T - 30 * MIN, how: "retry" }], ...over }) as Task;
  const delivery = (over: Partial<Delivery>): Delivery => ({ id: "d1", reminderIds: [], kind: "note", task: { id: "t_abc", state: "done" }, createdAt: T, state: "pending", attempts: 0, ...over });

  it("when the report reached the user", () => {
    expect(deliveredAt(task(), [delivery({})])).toBeNull();
    expect(deliveredAt(task(), [delivery({ state: "sent", sentAt: T + 9_000 })])).toBe(T + 9_000);
    const note = delivery({ id: "d2", task: undefined, state: "sent", sentAt: T + 8 * HOUR });
    expect(deliveredAt(task(), [delivery({ state: "sent", mergedInto: "d2" }), note])).toBe(T + 8 * HOUR);
    // Merged into a note still held (quiet hours): not yet.
    expect(deliveredAt(task(), [delivery({ state: "sent", mergedInto: "d2" }), { ...note, state: "pending", sentAt: undefined }])).toBeNull();
    expect(deliveredAt(task(), [])).toBe(T);
    expect(deliveredAt(task(), [delivery({ createdAt: T - HOUR, state: "sent", sentAt: T - HOUR })])).toBe(T);
  });

  it("the grace, and a tab in view", () => {
    const sent = [delivery({ state: "sent", sentAt: T + 5_000 })];
    expect(closeDueAt(task(), sent, undefined, GRACE)).toBe(T + 5_000 + GRACE);
    expect(closeDueAt(task(), sent, T + 3 * MIN, GRACE)).toBe(T + 3 * MIN + FOCUS_HOLD_MS);
    expect(closeDueAt(task(), sent, T + 3 * MIN, 10 * MIN)).toBe(T + 13 * MIN);
    expect(closeDueAt(task(), [delivery({})], undefined, GRACE)).toBeNull();
  });

  it("whose last message it was", () => {
    const run: RunRecord = { agentId: "a2", startedAt: T - 30 * MIN, how: "retry", resumes: [{ at: T - 10 * MIN, why: "died" }] };
    expect(ownSentAt(task(), run)).toBe(T - 10 * MIN);
    expect(ownSentAt(task(), { ...run, sentAt: T - 5 * MIN })).toBe(T - 5 * MIN);
    expect(ownSentAt(task({ answer: { text: "go", at: T - 2 * MIN, via: "thread", messageId: "m", state: "sent" } }), run)).toBe(T - 2 * MIN);
    expect(typedAt(task(), run, { lastUserMessageAt: T - 10 * MIN + 30_000 })).toBeNull();
    expect(typedAt(task(), run, { lastUserMessageAt: T - 10 * MIN + TYPED_SLACK_MS + 1 })).toBe(T - 10 * MIN + TYPED_SLACK_MS + 1);
    expect(typedAt(task(), { ...run, typedAt: T - 20 * MIN }, { lastUserMessageAt: null })).toBe(T - 20 * MIN);
  });

  it("which messages hopkins wrote, and which nobody typed", () => {
    // Typed in the app (a random id), "hopkins: …" is the user's; read back with no id, it is hopkins's note.
    expect(hopkinsWrote({ id: "b9e2dd31-cb6d", text: "hopkins: please also check the logs" })).toBe(false);
    // An injected block in front of the user's words does not hide them.
    expect(hopkinsWrote({ id: "u-1", text: "<system-reminder>The date changed.</system-reminder>\n\nfix the second bug too" })).toBe(false);
    expect(hopkinsWrote({ id: "u-2", text: "<system-reminder>The date changed.</system-reminder>" })).toBe(true);
    expect(hopkinsWrote({ id: "u-3", text: "<task-notification><task-id>b1</task-id></task-notification>\n\n[Request interrupted by user]" })).toBe(true);
    expect(hopkinsWrote({ id: "hopkins-resume-t_abc-1796018973122", text: "anything" })).toBe(true);
    expect(hopkinsWrote({ id: "46c58bbb-7892", text: "hopkins started this conversation to do something the user asked for…" })).toBe(true);
    expect(hopkinsWrote({ id: null, text: "hopkins: this run stopped at 11:38am before it finished (…). Pick up where you left off." })).toBe(true);
    expect(hopkinsWrote({ id: null, text: "hopkins asked for this check. The user is not watching; answer only from what you can see." })).toBe(true);
    // Notes Claude Code injects itself, and a stop's marker, are nobody's typing.
    expect(hopkinsWrote({ id: null, text: "<task-notification> <task-id>b57udq3w5</task-id> <summary>Monitor event</summary></task-notification>" })).toBe(true);
    expect(hopkinsWrote({ id: null, text: "[Request interrupted by user]" })).toBe(true);
    expect(hopkinsWrote({ id: "b9e2dd31-cb6d", text: "also add the photo from Sunday" })).toBe(false);
    expect(hopkinsWrote({ id: null, text: "hopkins, why did you stop?" })).toBe(false);
    // Between two injected blocks, too; and one that nothing closes is a text like any other, however often it opens.
    const block = (tag: string) => `<${tag}>a job's notice</${tag}>`;
    expect(hopkinsWrote({ id: "u-4", text: `${block("system-reminder")}${block("task-notification")}\n${block("system-reminder")}` })).toBe(true);
    expect(hopkinsWrote({ id: "u-5", text: `${block("system-reminder")} stop there ${block("task-notification")}` })).toBe(false);
    expect(soon(() => hopkinsWrote({ id: "u-6", text: "<system-reminder>".repeat(20_000) }))).toBe(false);
    expect(soon(() => hopkinsWrote({ id: "u-7", text: "[Request interrupted".repeat(20_000) }))).toBe(false);
  });

  it("what to do with each run", () => {
    const t = task();
    const mine = { ...idleView(), labels: { "hopkins.role": "task", "hopkins.task": "t_abc" } };
    expect(verdict(t, t.runs![1]!, mine, null)).toEqual({ kind: "close", why: "done" });
    expect(verdict(t, t.runs![0]!, mine, null)).toEqual({ kind: "close", why: "superseded" });
    expect(verdict(t, t.runs![1]!, { ...mine, archived: true }, null)).toEqual({ kind: "already" });
    expect(verdict(t, t.runs![1]!, { ...mine, turnStartedAt: T }, null)).toMatchObject({ kind: "wait" });
    expect(verdict(t, t.runs![1]!, { ...mine, background: 1 }, null)).toMatchObject({ kind: "wait" });
    expect(verdict(t, t.runs![1]!, { ...mine, permissions: 1 }, null)).toMatchObject({ kind: "wait", why: "a permission waits" });
    expect(verdict(t, t.runs![1]!, { ...mine, labels: {} }, null)).toEqual({ kind: "keep", why: "not-hopkins" });
    expect(verdict(t, t.runs![1]!, null, null)).toEqual({ kind: "keep", why: "gone" });
    expect(verdict(t, t.runs![1]!, { ...mine, lastUserMessageAt: T + HOUR }, null)).toMatchObject({ kind: "keep", why: "yours" });
  });
});

describe("what the app has in view", () => {
  it("is a run of hopkins's when the focused composer carries its task id, and nothing else", () => {
    const composer = (context: string, metadata: Record<string, unknown>) => ({ context, agent: { metadata } });
    expect(focusedTask([composer("agent", { "hopkins.task": "t_k3x9qa" })])).toBe("t_k3x9qa");
    expect(focusedTask([composer("agent", {})])).toBeNull();
    expect(focusedTask([composer("draft", { "hopkins.task": "t_k3x9qa" })])).toBeNull();
    expect(focusedTask([composer("agent", { "hopkins.task": "../../etc" })])).toBeNull();
    expect(focusedTask([])).toBeNull();
  });
});

function idleView(): RunView {
  return { status: "idle", turnStartedAt: null, background: 0, permissions: 0, lastError: null, updatedAt: null, lastUserMessageAt: null, provider: "claude", cwd: "/x", sessionId: null, archived: false };
}
