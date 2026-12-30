#!/usr/bin/env node
// One hopkins, two computers, for real: hopkins on one and nothing but fake agents on the other (two.mjs).
// It proves what the unit tests can only imitate: that a run really starts over there, in a folder only
// that computer has, and comes through hopkins's own restart, the other computer dying under it, and
// somebody typing into it there. No real agents, no tokens; about five minutes.
//
//   HOPKINS_PASEO_BIN=<a paseo binary> node scripts/sim/two-runs.mjs

import path from "node:path";
import { asUser, attic, attics, begin, briefed, check, fake, here, idOf, kept, say, sleep, state, task, took, trial, until } from "./two.mjs";

async function give(text, steps, extra = {}) {
  const r = await task({ action: "create", text, instructions: `${text}, as a trial.\n${fake(steps)}`, when: "tomorrow 9am", computer: "attic", cwd: "~/garden", ...extra });
  const id = idOf(r.text) ?? state().elsewhere?.tasks?.find((t) => t.text === text)?.id ?? state().elsewhere?.series?.find((s) => s.text === text)?.id ?? null;
  return { ...r, id };
}
await trial(async () => {
  await begin();
  await here.install({ THREAD_MODEL: "fakeagent/fake", CLOSE_AFTER_SECONDS: "15" });
  say("hopkins is on the first");

  const listed = await until(async () => /attic/.test((await task({ action: "list" })).text) && (await task({ action: "list" })).text, 60);
  check("hopkins names the other computer by itself", /Computers a task can run on: this one; attic\./.test(listed ?? ""), listed);

  // ---- what cannot work is said at once, not at 9 tomorrow
  const nowhere = await give("sweep the roof", [{ report: "done", text: "Swept." }], { computer: "cellar" });
  check("a computer it does not know is refused, naming the ones it does", !nowhere.ok && /attic/.test(nowhere.text), nowhere.text);
  const noFolder = await give("sweep the shed", [{ report: "done", text: "Swept." }], { cwd: "~/shed" });
  check("a folder that computer does not have is refused at once", !noFolder.ok && /shed/.test(noFolder.text) && /attic/.test(noFolder.text), noFolder.text);

  // ---- a run over there
  const water = await give("water the garden", [{ work: "3m", every: "1m" }, { report: "done", text: "Watered." }]);
  check("a task for the other computer is taken, and says where", water.ok && /attic/.test(water.text), water.text);
  const paint = await give("paint the fence", [{ ask: "Red or blue?" }, { answer: true }]);
  const gate = await give("mend the gate", [{ ask: "Lock it tonight?" }, { answer: true }]);
  const daily = await give("feed the cat", [{ work: "1m", every: "30s" }, { report: "done", text: "Fed." }], { when: undefined, repeat: "daily", at: ["00:05"] });
  check("so is a repeating one", daily.ok && daily.id?.startsWith("s_"), daily.text);
  const long = await give("dig the pond", [{ work: "75m", every: "3m" }, { report: "done", text: "Dug." }]);

  const asked = Date.now();
  await Promise.all([water, paint, gate, daily, long].map((t) => task({ action: "run_now", id: t.id })));
  const ran = await until(() => briefed(attic.agents(), "water the garden")[0], 60);
  check("its run starts there, in the folder only that computer has", ran?.cwd === path.join(attics, "garden"), JSON.stringify(ran));
  if (ran) say(`      (${took(asked)} after "run now")`);
  check("and is told which computer it is on", /You are working on attic/.test(ran?.told[0] ?? ""), ran?.told[0]);

  const watered = await until(() => kept(water.id)?.state === "done" && kept(water.id), 60);
  check("its report comes home", watered?.report === "Watered.", JSON.stringify(kept(water.id)));

  const waiting = await until(() => kept(paint.id)?.state === "needs-you" && kept(paint.id), 60);
  check("its question comes home", waiting?.report === "Red or blue?", JSON.stringify(kept(paint.id)));
  // The question came in a turn hopkins began: whatever it says, the conversation can do nothing about it by itself.
  const alone = await task({ action: "answer", id: paint.id, text: "Red." }, { user: true });
  check("the conversation cannot answer it on its own", !alone.ok && /hopkins began this turn/.test(alone.text) && kept(paint.id)?.state === "needs-you", alone.text);
  const answered = await asUser({ action: "answer", id: paint.id, text: "Blue, please." });
  const painted = await until(() => kept(paint.id)?.state === "done" && kept(paint.id), 60);
  check("the answer goes in, in the user's own words", painted?.report === "Got your answer: Blue, please." || /Blue, please\./.test(painted?.report ?? ""), `${answered.text}\n${JSON.stringify(kept(paint.id))}`);

  const fed = await until(() => state().elsewhere?.tasks?.find((t) => t.series?.id === daily.id && t.state === "done"), 60);
  check("the repeating one's run is done there too", fed?.report === "Fed.", JSON.stringify(state().elsewhere?.tasks?.filter((t) => t.series)));

  // ---- somebody types into a run over there, not through hopkins
  const locked = await until(() => kept(gate.id)?.state === "needs-you" && kept(gate.id), 60);
  await attic.paseo("send", "--no-wait", locked.agentId, "Yes, lock it.");
  const shut = await until(() => kept(gate.id)?.state === "done" && kept(gate.id), 60);
  check("a question answered in the run over there is answered here too", /Yes, lock it\./.test(shut?.report ?? ""), JSON.stringify(kept(gate.id)));

  // ---- hopkins's own computer restarts under a run
  await here.daemon("restart");
  await until(async () => (await task({ action: "list" })).ok, 60);
  say("hopkins's own computer has restarted; the run over there was not touched");
  await until(async () => /working|running|in\b/.test((await task({ action: "list" })).text), 30);
  check("hopkins's restart sends nothing into a run that was fine", briefed(attic.agents(), "dig the pond")[0]?.told.length === 1, JSON.stringify(briefed(attic.agents(), "dig the pond").map((a) => a.told.slice(1))));

  // ---- the other computer dies under two runs
  const weed = await give("weed the beds", [{ work: "120m", every: "3m" }, { report: "done", text: "Weeded." }]);
  await task({ action: "run_now", id: weed.id });
  await until(() => briefed(attic.agents(), "weed the beds")[0], 60);
  await attic.daemon("kill");
  say("the other computer is dead");
  const away = await until(async () => {
    const text = (await task({ action: "list" })).text;
    return /attic \(offline now\)/.test(text) && text;
  }, 60);
  check("hopkins says it is offline", Boolean(away), (await task({ action: "list" })).text);
  const awayRun = await until(() => kept(long.id)?.away && kept(long.id), 60);
  check("a run there is kept as it is, waiting for its computer", awayRun?.state === "running", JSON.stringify(kept(long.id)));

  const rake = await give("rake the leaves", [{ report: "done", text: "Raked." }], { cwd: "~/leaves" });
  check("a task for it is still taken, and says when its folder will be looked for", rake.ok && /offline/.test(rake.text), rake.text);
  const seeds = await give("order seeds", [{ report: "done", text: "Ordered." }, { say: "Bulbs too." }]);
  await task({ action: "run_now", id: seeds.id });
  const stopped = await asUser({ action: "stop", id: weed.id });
  check("a run there can be stopped without waiting for it", kept(weed.id)?.state === "cancelled", `${stopped.text}\n${JSON.stringify(kept(weed.id))}`);
  await sleep(20_000); // more than one of hopkins's ticks
  check("nothing meant for it runs here instead", briefed(here.agents(), "order seeds").length === 0 && briefed(here.agents(), "dig the pond").length === 0);
  check("a task that is due waits for it", !["failed", "missed", "done"].includes(kept(seeds.id)?.state), JSON.stringify(kept(seeds.id)));

  await attic.daemon("start");
  const back = Date.now();
  say("the other computer is back");
  const ordered = await until(() => kept(seeds.id)?.state === "done" && kept(seeds.id), 90);
  check("what waited starts once it is back", Boolean(ordered), JSON.stringify(kept(seeds.id)));
  if (ordered) {
    say(`      (done ${took(back)} after it came back)`);
    await attic.paseo("send", "--no-wait", ordered.agentId, "and some bulbs, please");
  }
  const dug = await until(() => kept(long.id)?.state === "done" && kept(long.id), 150);
  check("the run it cut off is picked up, and finishes", dug?.report === "Dug.", JSON.stringify(kept(long.id)));
  const pond = briefed(attic.agents(), "dig the pond");
  check("with one message into it, in the same conversation", pond.length === 1 && pond[0].told.length === 2, JSON.stringify(pond.map((a) => a.told.slice(1))));
  const beds = briefed(attic.agents(), "weed the beds");
  check("the one that was stopped is not", beds.length === 1 && beds[0].told.length === 1, JSON.stringify(beds.map((a) => a.told.slice(1))));

  // ---- what the user was told
  const told = here.agents().flatMap((a) => a.told);
  check("the user is told about these runs like any other, with the computer's name", told.some((t) => /water the garden/.test(t) && /attic/.test(t)), JSON.stringify(told.map((t) => t.slice(0, 300)), null, 1));
  const live = JSON.parse(await attic.paseo("ls", "--json"));
  const open = (id) => live.some((a) => id && String(a.id ?? a.agentId ?? a.shortId).startsWith(id.slice(0, 7)));
  check("finished runs' tabs close over there", !open(fed?.agentId) && !open(watered?.agentId), JSON.stringify(live));
  check("one the user typed into stays open: it is theirs", open(ordered?.agentId) && kept(seeds.id)?.runs?.[0]?.kept === "yours", JSON.stringify(kept(seeds.id)));
});
