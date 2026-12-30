// What the two trials of two computers share (two-runs.mjs, two-chats.mjs): two isolated Paseos on this
// machine, linked the way a person links them (`paseo host add`), with nothing but fake agents on
// either. "here" is where hopkins keeps things (port 7811), "attic" the other computer (the port after
// it). The attic has a home folder of its own, so "~/garden" is there and nowhere else.
//
//   HOPKINS_PASEO_BIN   a paseo binary
//   HOPKINS_TWO_DIR     where both live; HOPKINS_TWO_PORT the first port. Two trials at once need two of each.
//   KEEP=1              leaves both running to look at

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const run = promisify(execFile);
export const SIM = path.dirname(fileURLToPath(import.meta.url));
export const BASE = process.env.HOPKINS_TWO_DIR ?? path.join(os.homedir(), ".cache", "hk-two-computers");
export const PORT = Number(process.env.HOPKINS_TWO_PORT ?? 7811);
// The binary's default is worked out here: the attic has a home folder of its own.
const PASEO = process.env.HOPKINS_PASEO_BIN ?? path.join(os.homedir(), ".cache", "hopkins-dev", "paseo-0.16.1", "node_modules", ".bin", "paseo");
const started = Date.now();
const since = () => `${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s`;
export const say = (text) => console.log(`${since()}  ${text}`);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Seconds since `at`, as said in a trial's lines. */
export const took = (at) => `${((Date.now() - at) / 1000).toFixed(1)}s`;

/** One of the two: its own Paseo home, port, password and fake agents' notes. */
function computer(name, port, home) {
  const dir = path.join(BASE, name);
  const env = { ...process.env, HOPKINS_PASEO_BIN: PASEO, HK_SUPERVISOR_DIR: dir, HK_SUPERVISOR_PORT: String(port), FAKE_STATE_DIR: path.join(dir, "fake-state"), ...(home ? { HOME: home } : {}) };
  const script = async (file, ...args) => (await run(path.join(SIM, file), args, { env, maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
  return {
    name,
    dir,
    port,
    /** What hopkins keeps on it. */
    data: path.join(dir, "home", "plugin-data", "hopkins"),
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

export const attics = path.join(BASE, "attic-home");
export const here = computer("here", PORT);
export const attic = computer("attic", PORT + 1, attics);

/**
 * What the Paseo app has on a computer: `use` gets the very client it talks to that computer with, from
 * the Paseo being tried.
 */
export async function app(computer, use) {
  const { DaemonClient } = await import(pathToFileURL(createRequire(fs.realpathSync(PASEO)).resolve("@getpaseo/client/internal/daemon-client")));
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${computer.port}/ws`,
    clientId: "hopkins-trial",
    clientType: "cli",
    password: fs.readFileSync(path.join(computer.dir, "password"), "utf8").trim(),
    reconnect: { enabled: false },
  });
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

/** Changes hopkins's settings on a computer, as its settings screen does. */
export const change = (computer, values) =>
  app(computer, async (client) => {
    const now = await client.invokePluginRpc("hopkins", "settings.hopkins.read", {});
    const saved = await client.invokePluginRpc("hopkins", "settings.hopkins.write", { revision: now.revision, values: { ...now.values, ...values } });
    if (saved.status !== "saved") throw new Error(`the settings on ${computer.name} were not saved: ${JSON.stringify(saved)}`);
  });

/** What the app is told of hopkins's place on a computer: a helper or not, and who listens to whom. */
export const placeOf = (computer) =>
  app(computer, async (client) => {
    const line = client.observePluginRpc("hopkins", "hopkins.place.watch", {});
    try {
      return await new Promise((resolve, reject) => {
        const late = setTimeout(() => reject(new Error("no answer")), 5_000);
        line.subscribe({
          snapshot: () => undefined,
          update: (m) => {
            clearTimeout(late);
            if (m.type === "plugin.rpc.event") resolve(m.payload.event);
            else reject(new Error(JSON.stringify(m)));
          },
          error: reject,
        });
        line.ready.catch(reject);
      });
    } finally {
      await line.release().catch(() => {});
    }
  });

/** A call of one of hopkins's tools, as an agent here makes it. `user`: from the hopkins conversation itself. */
export async function tool(name, args, { user = false } = {}) {
  const read = (file) => fs.readFileSync(path.join(here.data, file), "utf8").trim();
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
export const task = (args, who) => tool("hopkins_task", args, who);

/**
 * The same, as the user has it done in the hopkins conversation: they write there, and only then do its
 * tools work. (A message of hopkins's own may begin a turn in between; then they write again.)
 */
export async function asUser(args) {
  let r = { ok: false, text: "" };
  for (let i = 0; i < 6; i++) {
    await here.paseo("send", "--no-wait", state().thread.agentId, "Yes, go on.");
    await sleep(700);
    r = await task(args, { user: true });
    if (!/hopkins began this turn/.test(r.text)) break;
  }
  return r;
}

/** The same, by a chat on a computer: through the very bridge its session was given, started anew. */
export function chatCalls(computer, agentId, name, args) {
  return new Promise((resolve, reject) => {
    const bridge = spawn(process.execPath, [path.join(computer.data, "mcp-bridge.mjs"), agentId], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    bridge.stdout.on("data", (chunk) => {
      out += chunk;
      if (!out.includes("\n")) return;
      bridge.kill();
      const { result, error } = JSON.parse(out.split("\n")[0]);
      resolve(result ? { ok: !result.isError, text: result.content[0].text } : { ok: false, text: error.message });
    });
    bridge.on("error", reject);
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
  });
}

export const state = () => JSON.parse(fs.readFileSync(path.join(here.data, "state.json"), "utf8"));
/** The task as hopkins keeps it, wherever it keeps it (another computer's are under a key of their own). */
export const kept = (id) => {
  const s = state();
  return [...(s.elsewhere?.tasks ?? []), ...(s.tasks ?? [])].find((t) => t.id === id) ?? null;
};

const results = [];
export function check(what, ok, detail = "") {
  results.push(ok);
  console.log(`${since()}  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : `\n              ${String(detail).replaceAll("\n", "\n              ")}`}`);
}
/** Waits until `test` gives something, and returns it (null when it never did). */
export async function until(test, seconds) {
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

export const fake = (steps, speed = 60) => `FAKE ${JSON.stringify({ speed, steps })}`;
export const idOf = (text) => /\b([ts]_[a-z0-9]{4,})\b/.exec(text)?.[1] ?? null;
export const briefed = (agents, text) => agents.filter((a) => a.told.some((t) => t.includes(`${text}, as a trial.`)));

/** Both computers up and linked, from nothing, with the fake agents on them. Ends any trial before it. */
export async function begin() {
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
}

/** Runs a trial to its end, whatever happens in it, says how it went, and leaves nothing running. */
export async function trial(main) {
  try {
    await main();
  } catch (error) {
    check("the trial ran to its end", false, error?.stderr || error?.stack || error);
  }
  const failed = results.filter((ok) => !ok).length;
  if (failed) {
    for (const c of [here, attic]) {
      const log = path.join(c.dir, "home", "daemon.log");
      if (!fs.existsSync(log)) continue;
      const lines = fs.readFileSync(log, "utf8").split("\n").filter((l) => /hopkins/i.test(l));
      console.log(`\nhopkins's last words on ${c.name}, in ${log}:\n${lines.slice(-25).join("\n")}`);
    }
  }
  if (process.env.KEEP !== "1") await Promise.all([here, attic].map((c) => c.daemon("stop").catch(() => {})));
  console.log(`\n${since()}  ${results.length - failed} of ${results.length} held`);
  process.exit(failed ? 1 : 0);
}
