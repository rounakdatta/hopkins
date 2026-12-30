#!/usr/bin/env node
// The chats on one computer using the hopkins on another, for real (two.mjs): hopkins keeps things on the
// first, and on the second it is a helper from the start. It proves what the unit tests can only imitate:
// that the line between the two is found by itself over Paseo's own connection, comes back after either
// computer went away, and that a setting changes who keeps what while both run. No real agents, no
// tokens; about a minute and a half.
//
//   HOPKINS_PASEO_BIN=<a paseo binary> node scripts/sim/two-chats.mjs

import fs from "node:fs";
import path from "node:path";
import { attic, attics, begin, briefed, change, chatCalls, check, fake, here, idOf, kept, placeOf, say, state, took, tool, trial, until } from "./two.mjs";

const reminders = (words) => state().reminders.filter((r) => r.text === words);
const keptThere = () => path.join(attic.data, "state.json");

await trial(async () => {
  await begin();
  await Promise.all([
    here.install({ THREAD_MODEL: "fakeagent/fake", CLOSE_AFTER_SECONDS: "15" }),
    attic.install({ THREAD_MODEL: "fakeagent/fake", SETTINGS: JSON.stringify({ useAnother: true }) }),
  ]);
  const chat = JSON.parse(await attic.paseo("run", "--provider", "fakeagent", "--cwd", path.join(attics, "garden"), "--title", "the roses", "--json", fake([{ say: "Hello." }]))).agentId;
  /** What that chat gets for a call of one of its tools. */
  const asks = (name, args) => chatCalls(attic, chat, name, args);
  say("hopkins is on both, and on the attic it uses another one; a chat is open there");

  // ---- nobody listens yet
  const early = asks("hopkins_remind", { text: "prune the roses", when: "tomorrow 9am" });
  const found = await until(async () => (await placeOf(here)).computers.find((c) => c.name === "attic" && c.online), 30);
  check("hopkins finds the other computer, and does not listen to its chats unasked", found && !found.served && !found.listening, JSON.stringify(found));
  const alone = await placeOf(attic);
  check("there it says it keeps nothing and nobody listens", alone.helper && !alone.heard && alone.open === 0, JSON.stringify(alone));
  const unheard = await early;
  check("a chat there is told that nothing was set", !unheard.ok && /^Not done: .*Nothing was set or changed/.test(unheard.text) && reminders("prune the roses").length === 0, unheard.text);

  // ---- the user says its chats may
  const allowed = Date.now();
  await change(here, { chatsFrom: [found.id] });
  const heard = await until(async () => (await placeOf(attic)).heard, 30);
  check("one switch here, and they are listened to", heard, JSON.stringify(await placeOf(attic)));
  say(`      (${took(allowed)} after the switch)`);
  const line = (await placeOf(here)).computers.find((c) => c.name === "attic");
  check("the settings screen here says so", line?.served && line.listening, JSON.stringify(line));

  // ---- reminders
  await tool("hopkins_remind", { text: "call the bank", when: "tomorrow 10am" });
  const soon = await asks("hopkins_remind", { text: "open the window", when: "in 1m" });
  const roses = await asks("hopkins_remind", { text: "prune the roses", when: "tomorrow 9am" });
  const rose = reminders("prune the roses")[0];
  check("a chat there sets a reminder, and it is kept here with where it was set", soon.ok && roses.ok && rose?.source.computer?.name === "attic" && rose.source.agentId === chat && rose.source.agentTitle === "the roses", `${roses.text}\n${JSON.stringify(rose)}`);
  check("and nothing is kept there: no list, no conversation", !fs.existsSync(keptThere()) && !/hopkins/i.test(await attic.paseo("ls", "--json")), await attic.paseo("ls", "--json"));
  const theirs = await asks("hopkins_reminders", {});
  check("it sees what was set there, and nothing else", /prune the roses/.test(theirs.text) && !/call the bank/.test(theirs.text), theirs.text);
  const bank = reminders("call the bank")[0];
  const meddled = await asks("hopkins_close_reminder", { id: bank.id, as: "done" });
  check("nor can it change anything else", !meddled.ok && reminders("call the bank")[0].state === bank.state, meddled.text);
  const both = (await tool("hopkins_reminders", {})).text;
  check("a chat here sees both, and where that one was set", /call the bank/.test(both) && /prune the roses.*attic/.test(both), both);

  // ---- a task
  const brief = `sharpen the shears, as a trial.\n${fake([{ work: "1m" }, { report: "done", text: "Sharp." }])}`;
  const away = await asks("hopkins_task", { action: "create", text: "sharpen the shears", instructions: brief, when: "tomorrow 9am", computer: "this one" });
  check("it cannot have anything done on another computer", !away.ok && /computer/.test(away.text), away.text);
  const shears = await asks("hopkins_task", { action: "create", text: "sharpen the shears", instructions: brief, when: "tomorrow 9am", cwd: "~/garden" });
  const id = idOf(shears.text) ?? state().elsewhere?.tasks?.find((t) => t.text === "sharpen the shears")?.id;
  await asks("hopkins_task", { action: "run_now", id });
  const sharp = await until(() => kept(id)?.state === "done" && kept(id), 60);
  check("what it asks for is done on its own computer", sharp?.report === "Sharp." && briefed(attic.agents(), "sharpen the shears")[0]?.cwd === path.join(attics, "garden") && briefed(here.agents(), "sharpen the shears").length === 0, `${shears.text}\n${JSON.stringify(kept(id))}`);
  check("and it can look it up", /sharpen the shears/.test((await asks("hopkins_task", { action: "list" })).text));
  const times = [];
  for (let i = 0; i < 9; i++) {
    const at = performance.now();
    await asks("hopkins_reminders", {});
    times.push(performance.now() - at);
  }
  say(`      (a call from there takes ${times.sort((a, b) => a - b)[4].toFixed(0)} ms, with a bridge started for each)`);

  // ---- hopkins's own computer goes away, and comes back
  await here.daemon("kill");
  say("hopkins's own computer is dead");
  const meanwhile = await asks("hopkins_remind", { text: "water the roses", when: "tomorrow 11am" });
  check("a chat there hears that nothing was set", !meanwhile.ok && /Nothing was set or changed/.test(meanwhile.text), meanwhile.text);
  const starting = Date.now();
  const start = here.daemon("start");
  // Asked while it starts, again and again (a busy machine takes its time): each is refused until one is heard, and that one is done once.
  let patient = null;
  let tries = 0;
  while (tries++ < 10 && !patient?.ok) patient = await asks("hopkins_remind", { text: "tie up the roses", when: "tomorrow noon" });
  say(`      (${took(starting)} after it was started again, asked ${tries - (patient.ok ? 1 : 0)} times)`);
  await start;
  check("one that asks while it comes back waits for it, and is done once", patient.ok && reminders("tie up the roses").length === 1 && reminders("water the roses").length === 0, `${patient.text}\n${JSON.stringify(state().reminders.map((r) => r.text))}`);

  // ---- the other computer does
  await attic.daemon("kill");
  say("the other computer is dead");
  check("hopkins says so where its chats are allowed", Boolean(await until(async () => (await placeOf(here)).computers.some((c) => c.name === "attic" && c.served && !c.listening), 30)), JSON.stringify(await placeOf(here)));
  await attic.daemon("start");
  const again = Date.now();
  check("back, its chats are listened to without anybody doing anything", Boolean(await until(async () => (await placeOf(attic)).heard, 60)), JSON.stringify(await placeOf(attic).catch(String)));
  say(`      (${took(again)} after it was up)`);
  const back = await asks("hopkins_reminders", {});
  check("and still know what they set", back.ok && /tie up the roses/.test(back.text) && !/call the bank/.test(back.text), back.text);

  // ---- the user changes who keeps things, while everything runs
  await change(attic, { useAnother: false });
  const own = await until(async () => {
    const at = await placeOf(attic);
    return !at.helper && at;
  }, 30);
  const compost = await until(async () => {
    const r = await asks("hopkins_remind", { text: "turn the compost", when: "tomorrow 9am" });
    return r.ok && r;
  }, 30);
  check("it may keep its own things instead, at once", own && compost && /turn the compost/.test(fs.readFileSync(keptThere(), "utf8")) && reminders("turn the compost").length === 0, compost?.text);
  await change(attic, { useAnother: true });
  const helper = await until(async () => {
    const at = await placeOf(attic);
    return at.helper && at.heard && at;
  }, 45);
  check("and go back to using this one, which says what it left there", helper?.open === 1, JSON.stringify(await placeOf(attic)));
  const other = await asks("hopkins_reminders", {});
  check("with the same reminders as before", other.ok && /prune the roses/.test(other.text) && !/turn the compost/.test(other.text), other.text);
  await change(here, { chatsFrom: [] });
  check("one switch here, and nobody listens to them any more", Boolean(await until(async () => !(await placeOf(attic)).heard, 10)), JSON.stringify(await placeOf(attic)));

  // ---- what reached the user, in the one conversation
  const told = () => here.agents().flatMap((a) => a.told);
  check("the reminder set there comes in the conversation here", Boolean(await until(() => told().some((t) => /open the window/.test(t) && /attic/.test(t)), 60)), JSON.stringify(told().map((t) => t.slice(0, 200)), null, 1));
  check("so does the report of what was done there", told().some((t) => /sharpen the shears/.test(t) && /Sharp\./.test(t)), JSON.stringify(told().map((t) => t.slice(0, 200)), null, 1));
});
