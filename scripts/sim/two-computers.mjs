#!/usr/bin/env node
// One hopkins, two computers, for real: two isolated Paseos on this machine, linked the way a person
// links them (`paseo host add`), hopkins on one and nothing but fake agents on the other. It proves
// what the unit tests can only imitate: that a run really starts over there, in a folder only that
// computer has, and comes through hopkins's own restart, the other computer dying under it, and
// somebody typing into it there. No real agents, no tokens; about three minutes.
//
//   HOPKINS_PASEO_BIN=<a paseo binary> node scripts/sim/two-computers.mjs
//
// "here" has hopkins (port 7811), "attic" is the other computer (7812). The attic has a home folder
// of its own, so "~/garden" is there and nowhere else. KEEP=1 leaves both running to look at.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SIM = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.HOPKINS_TWO_DIR ?? path.join(os.homedir(), ".cache", "hk-two-computers");
const PORT = Number(process.env.HOPKINS_TWO_PORT ?? 7811);
const started = Date.now();
const since = () => `${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s`;
const say = (text) => console.log(`${since()}  ${text}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One of the two: its own Paseo home, port, password and fake agents' notes. */
function computer(name, port, home) {
  const dir = path.join(BASE, name);
  const env = { ...process.env, HK_SUPERVISOR_DIR: dir, HK_SUPERVISOR_PORT: String(port), FAKE_STATE_DIR: path.join(dir, "fake-state"), ...(home ? { HOME: home } : {}) };
  // The binary's default is worked out from HOME, which the attic has its own of.
  env.HOPKINS_PASEO_BIN ??= path.join(os.homedir(), ".cache", "hopkins-dev", "paseo-0.16.1", "node_modules", ".bin", "paseo");
  const script = async (file, ...args) => (await run(path.join(SIM, file), args, { env, maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
  return {
    name,
    dir,
    port,
    daemon: (what) => script("daemon.sh", what),
    paseo: (...args) => script("paseo.sh", ...args),
    install: (extra) => run(path.join(SIM, "install-hopkins.sh"), [], { env: { ...env, ...extra }, maxBuffer: 32 * 1024 * 1024 }).then((r) => r.stdout.trim()),
    /** What each fake agent on this computer was told, and where it worked: its own notes, not hopkins's word for it. */
    agents: () =>
      fs
        .readdirSync(path.join(dir, "fake-state"))
        .filter((f) => /^fake-.*\.json$/.test(f))
        .map((f) => JSON.parse(fs.readFileSync(path.join(dir, "fake-state", f), "utf8")))
        .map((s) => ({ session: s.sessionId, cwd: s.cwd, told: s.history.filter((m) => m.role === "user").map((m) => m.text) })),
  };
}

const attics = path.join(BASE, "attic-home");
const here = computer("here", PORT);
const attic = computer("attic", PORT + 1, attics);
const data = path.join(here.dir, "home", "plugin-data", "hopkins");

/** A call of one of hopkins's tools, as an agent's own bridge makes it. `user`: from the hopkins conversation itself. */
async function tool(name, args, { user = false } = {}) {
  const read = (file) => fs.readFileSync(path.join(data, file), "utf8").trim();
  const res = await fetch(`http://127.0.0.1:${read("mcp-port")}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${read("mcp-token")}`,
      "x-hopkins-agent": user ? "hopkins-thread" : "sim-agent",
      ...(user ? { "x-hopkins-thread-key": read("mcp-thread-key") } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = await res.json();
  return { ok: !result.isError, text: result.content[0].text };
}
const task = (args, who) => tool("hopkins_task", args, who);

const state = () => JSON.parse(fs.readFileSync(path.join(data, "state.json"), "utf8"));
/** The task as hopkins keeps it, wherever it keeps it (another computer's are under a key of their own). */
const kept = (id) => {
  const s = state();
  return [...(s.elsewhere?.tasks ?? []), ...(s.tasks ?? [])].find((t) => t.id === id) ?? null;
};

const results = [];
function check(what, ok, detail = "") {
  results.push(ok);
  console.log(`${since()}  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : `\n              ${String(detail).replaceAll("\n", "\n              ")}`}`);
}
/** Waits until `test` gives something, and returns it (null when it never did). */
async function until(test, seconds) {
  const stop = Date.now() + seconds * 1000;
  for (;;) {
    const got = await Promise.resolve()
      .then(test)
      .catch(() => null);
    if (got) return got;
    if (Date.now() > stop) return null;
    await sleep(250);
  }
}

const fake = (steps, speed = 60) => `FAKE ${JSON.stringify({ speed, steps })}`;
const idOf = (text) => /\b([ts]_[a-z0-9]{4,})\b/.exec(text)?.[1] ?? null;
async function give(text, steps, extra = {}) {
  const r = await task({ action: "create", text, instructions: `${text}, as a trial.\n${fake(steps)}`, when: "tomorrow 9am", computer: "attic", cwd: "~/garden", ...extra });
  const id = idOf(r.text) ?? state().elsewhere?.tasks?.find((t) => t.text === text)?.id ?? state().elsewhere?.series?.find((s) => s.text === text)?.id ?? null;
  return { ...r, id };
}
const briefed = (agents, text) => agents.filter((a) => a.told.some((t) => t.includes(`${text}, as a trial.`)));

async function main() {
  // A trial starts from nothing. Only ever this script's own folder: it says so itself.
  const mark = path.join(BASE, "made-by-two-computers");
  if (fs.existsSync(BASE) && !fs.existsSync(mark)) throw new Error(`${BASE} is there and is not this script's: set HOPKINS_TWO_DIR to another folder`);
  await Promise.all([here, attic].map((c) => (fs.existsSync(c.dir) ? c.daemon("stop").catch(() => {}) : null)));
  fs.rmSync(BASE, { recursive: true, force: true });
  fs.mkdirSync(path.join(attics, "garden"), { recursive: true });
  fs.writeFileSync(mark, "");

  await Promise.all([here, attic].map((c) => c.daemon("start")));
  await Promise.all([here, attic].map((c) => c.paseo("plugin", "add", path.join(SIM, "fake-provider"))));
  const password = encodeURIComponent(fs.readFileSync(path.join(attic.dir, "password"), "utf8").trim());
  await here.paseo("host", "add", "--label", "attic", `tcp://127.0.0.1:${attic.port}?password=${password}`);
  await here.install({ THREAD_MODEL: "fakeagent/fake", CLOSE_AFTER_SECONDS: "15" });
  say("both computers are up and linked, hopkins is on the first");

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
  if (ran) say(`      (${((Date.now() - asked) / 1000).toFixed(1)}s after "run now")`);
  check("and is told which computer it is on", /You are working on attic/.test(ran?.told[0] ?? ""), ran?.told[0]);

  const watered = await until(() => kept(water.id)?.state === "done" && kept(water.id), 60);
  check("its report comes home", watered?.report === "Watered.", JSON.stringify(kept(water.id)));

  const waiting = await until(() => kept(paint.id)?.state === "needs-you" && kept(paint.id), 60);
  check("its question comes home", waiting?.report === "Red or blue?", JSON.stringify(kept(paint.id)));
  const answered = await task({ action: "answer", id: paint.id, text: "Blue, please." }, { user: true });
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
  const stopped = await task({ action: "stop", id: weed.id }, { user: true });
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
    say(`      (done ${((Date.now() - back) / 1000).toFixed(1)}s after it came back)`);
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
}

const stop = () => Promise.all([here, attic].map((c) => c.daemon("stop").catch(() => {})));
try {
  await main();
} catch (error) {
  check("the trial ran to its end", false, error?.stderr || error?.stack || error);
}
const failed = results.filter((ok) => !ok).length;
if (failed) {
  const log = path.join(here.dir, "home", "daemon.log");
  if (fs.existsSync(log)) {
    const lines = fs.readFileSync(log, "utf8").split("\n").filter((l) => /hopkins/i.test(l));
    console.log(`\nhopkins's last words in ${log}:\n${lines.slice(-40).join("\n")}`);
  }
}
if (process.env.KEEP !== "1") await stop();
console.log(`\n${since()}  ${results.length - failed} of ${results.length} held`);
process.exit(failed ? 1 : 0);
