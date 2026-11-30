#!/usr/bin/env node
// One-time tidy of the run tabs hopkins left open before it learned to close them (0.5.1, 30 Nov 2026).
//
//   node tidy-old-runs.mjs                   plan only: writes plan.tsv and prints the counts; changes nothing
//   node tidy-old-runs.mjs --apply --batch 5 closes the next 5 planned runs, re-checking each one first
//
// A run is closed only when ALL hold (anything else stays open):
//   - hopkins started it for that task: it is in hopkins's task store AND Paseo's labels say
//     hopkins.role=task, hopkins.task=<that task> (never by a tab's name; the hopkins thread is role "thread");
//   - its task is done (a run whose task needs you, failed, was cancelled or is at work stays);
//   - the task finished over an hour ago, and nothing was sent into the run after it finished;
//   - it is not at work (Paseo's status is not running; `paseo archive` without --force refuses one anyway);
//   - the user never typed into it: every prompt in its Claude transcript is hopkins's (the brief, "hopkins: …"
//     pick-ups and nudges, or the answer hopkins passed on); a run whose transcript cannot be read stays.
// Closing = `paseo archive <id>`: the same archive as the tab's own close in the app. Nothing is deleted;
// Runs, History and its search still open it, and a message typed into it brings its tab back.
//
// Reads only files and `paseo ls/inspect` (fetch_agent): no run is loaded, so no process starts.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const here = path.dirname(new URL(import.meta.url).pathname);
const STATE = process.env.HOPKINS_STATE ?? path.join(HOME, ".paseo/plugin-data/hopkins/state.json");
const AGENTS = process.env.PASEO_AGENTS ?? path.join(HOME, ".paseo/agents");
const PLAN = path.join(here, "plan.tsv");
const CLOSED = path.join(here, "closed.tsv");
const HOUR = 3_600_000;
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const batch = Number(args[args.indexOf("--batch") + 1]) || 5;
// Times in the plan are in hopkins's own zone (its settings), else the host's.
const tz = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, ".paseo/plugin-settings/hopkins/hopkins.json"), "utf8")).values?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
})();
const local = (ms) => (ms ? new Date(ms).toLocaleString("en-GB", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }) : "-");
const paseo = (...a) => execFileSync("paseo", a, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });

function agentRecord(id) {
  for (const dir of fs.readdirSync(AGENTS)) {
    const f = path.join(AGENTS, dir, `${id}.json`);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
  }
  return null;
}

const transcriptDirs = [
  path.join(HOME, ".claude/projects"),
  ...(() => {
    const lanes = path.join(HOME, ".local/share/seamless-claude-accounts/lanes");
    try {
      return fs.readdirSync(lanes).map((l) => path.join(lanes, l, "projects"));
    } catch {
      return [];
    }
  })(),
];
function transcriptOf(sessionId) {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId ?? "")) return null;
  for (const root of transcriptDirs) {
    let folders = [];
    try {
      folders = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const folder of folders) {
      const f = path.join(root, folder, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  }
  return null;
}

/** Whether hopkins wrote this prompt (as server/tab-closer.ts hopkinsWrote, by words: a transcript keeps no Paseo ids). */
const hopkinsWrote = (text, relayed) => /^(hopkins: |hopkins started this conversation |hopkins asked for this check\. )/.test(text.trimStart()) || relayed.has(text.trim());

/** The prompts in a Claude transcript that hopkins did not write (the user's), or null when it cannot be read. */
function theirPrompts(file, relayed) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const found = [];
  for (const line of raw.split("\n")) {
    if (!line.includes('"type":"user"')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type !== "user" || e.isSidechain || e.isMeta || e.isCompactSummary || e.toolUseResult !== undefined) continue;
    const c = e.message?.content;
    const blocks = typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
    if (blocks.some((b) => b?.type === "tool_result")) continue;
    const text = blocks.find((b) => b?.type === "text")?.text ?? "";
    // Not typed by anyone: a stop's marker, or a note Claude Code itself injects (a background job finished).
    if (!text.trim() || /^(\[Request interrupted|<task-notification>|<system-reminder>)/.test(text.trim())) continue;
    if (!hopkinsWrote(text, relayed)) found.push({ at: e.timestamp, text: text.slice(0, 80) });
  }
  return found;
}

/** Every task hopkins's store knows, by id: those kept whole, the month archive files (whole records), and the short archive. */
function tasksById(state) {
  const byId = new Map();
  for (const a of state.archive ?? []) byId.set(a.id, { id: a.id, text: a.text, state: a.state, finishedAt: a.finishedAt ?? null, agentId: a.agentId ?? null, runs: [], answer: null });
  const dir = path.join(path.dirname(STATE), "archive");
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")) : []) {
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      try {
        const t = JSON.parse(line).task;
        if (t?.id) byId.set(t.id, t);
      } catch {}
    }
  }
  for (const t of state.tasks ?? []) byId.set(t.id, t);
  return byId;
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** A reminder's daily check ("Check: go to bed · 27 Nov"): the reminder and the date its verdict is logged under, if hopkins logged one. */
function checkVerdict(state, title, createdAt) {
  const m = /^Check: (.*?)(?: · (\d{1,2}) ([A-Z][a-z]{2}))?$/.exec(title ?? "");
  if (!m) return null;
  const created = new Date(createdAt);
  const date = m[2] ? `${created.getUTCFullYear()}-${String(MONTHS[m[3]] + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}` : new Date(created.getTime() + 5.5 * HOUR).toISOString().slice(0, 10);
  const reminder = (state.reminders ?? []).find((r) => r.text?.trim() === m[1].trim() && r.until);
  const logged = reminder?.until?.log?.find((e) => e.date === date);
  return reminder ? { reminder: reminder.id, date, logged: Boolean(logged) } : null;
}

function plan() {
  const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
  const tasks = tasksById(state);
  const now = Date.now();
  const statuses = new Map(JSON.parse(paseo("ls", "--json")).map((a) => [a.id, a.status]));
  // Every open run hopkins labelled as a task's (never the thread: its role is "thread"; never anyone else's chat).
  const open = [];
  for (const dir of fs.readdirSync(AGENTS)) {
    for (const f of fs.readdirSync(path.join(AGENTS, dir)).filter((n) => n.endsWith(".json"))) {
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(AGENTS, dir, f), "utf8"));
      } catch {
        continue;
      }
      if (!rec.archivedAt && rec.labels?.["hopkins.role"] === "task") open.push(rec);
    }
  }
  const rows = [];
  for (const rec of open) {
    const taskId = rec.labels["hopkins.task"];
    const t = tasks.get(taskId);
    const check = t ? null : checkVerdict(state, rec.title, rec.createdAt);
    const title = (t?.text ?? rec.title ?? "").replace(/\s+/g, " ").slice(0, 90);
    const finishedAt = t ? (t.finishedAt ?? null) : check?.logged ? Date.parse(rec.updatedAt ?? rec.createdAt) : null;
    const row = (decision, why) => rows.push({ decision, task: taskId, title, run: rec.id, finished: local(finishedAt), why, lastUserMessageAt: rec.lastUserMessageAt ?? "" });
    if (rec.metadata?.["hopkins.task"] !== undefined && rec.metadata["hopkins.task"] !== taskId) { row("keep", "its labels and metadata disagree"); continue; }
    if (!t && !check) { row("keep", "hopkins's store does not know its task"); continue; }
    if (t && t.state !== "done") { row("keep", `its task is ${t.state}`); continue; }
    if (check && !check.logged) { row("keep", `its check for ${check.date} is not logged on the reminder`); continue; }
    const kind = check ? "check" : t.agentId === rec.id ? "latest" : "superseded";
    if (!finishedAt || now - finishedAt < HOUR) { row("keep", "finished under an hour ago"); continue; }
    if ((statuses.get(rec.id) ?? rec.lastStatus) === "running") { row("keep", "at work"); continue; }
    const last = rec.lastUserMessageAt ? Date.parse(rec.lastUserMessageAt) : 0;
    if (kind !== "superseded" && last > finishedAt + 60_000) { row("keep", "a message reached it after it finished"); continue; }
    if (rec.provider !== "claude") { row("keep", `provider ${rec.provider}: its messages cannot be read`); continue; }
    const file = transcriptOf(rec.persistence?.sessionId);
    if (!file) { row("keep", "its transcript is not on disk"); continue; }
    const theirs = theirPrompts(file, new Set(t?.answer?.text ? [t.answer.text.trim()] : []));
    if (theirs === null) { row("keep", "its transcript cannot be read"); continue; }
    if (theirs.length) { row("keep", `you typed into it (${theirs.length}: "${theirs[0].text.replace(/[\t\n]/g, " ")}")`); continue; }
    row("close", kind === "check" ? `a daily check, logged on its reminder for ${check.date}; untouched` : kind === "superseded" ? "an earlier try of a done task; untouched" : "done, untouched, finished over an hour ago");
  }
  const order = { close: 0, keep: 1 };
  rows.sort((a, b) => order[a.decision] - order[b.decision] || a.title.localeCompare(b.title));
  const header = "decision\ttask\ttitle\trun\tfinished\twhy\tlastUserMessageAt";
  fs.writeFileSync(PLAN, [header, ...rows.map((x) => [x.decision, x.task, x.title, x.run, x.finished, x.why, x.lastUserMessageAt].join("\t"))].join("\n") + "\n");
  const count = (d) => rows.filter((x) => x.decision === d).length;
  console.log(`plan: ${PLAN}`);
  console.log(`open hopkins run tabs: ${rows.length} · close ${count("close")} · keep ${count("keep")}`);
  const tally = (d) => {
    const why = new Map();
    for (const x of rows.filter((y) => y.decision === d)) why.set(x.why.replace(/ \(.*$/, "").replace(/ for \d{4}-\d\d-\d\d/, ""), (why.get(x.why.replace(/ \(.*$/, "").replace(/ for \d{4}-\d\d-\d\d/, "")) ?? 0) + 1);
    for (const [w, n] of why) console.log(`  ${d} ${n}: ${w}`);
  };
  tally("close");
  tally("keep");
}

function applyBatch() {
  if (!fs.existsSync(PLAN)) throw new Error("no plan.tsv: run without --apply first");
  const done = new Set(fs.existsSync(CLOSED) ? fs.readFileSync(CLOSED, "utf8").split("\n").slice(1).map((l) => l.split("\t")[3]).filter(Boolean) : []);
  const rows = fs.readFileSync(PLAN, "utf8").trim().split("\n").slice(1).map((l) => l.split("\t")).filter((c) => c[0] === "close" && !done.has(c[3]));
  if (!fs.existsSync(CLOSED)) fs.writeFileSync(CLOSED, "closedAt\ttask\ttitle\trun\tfinished\n");
  let closed = 0;
  for (const [, task, title, run, finished, , lastUser] of rows.slice(0, batch)) {
    const rec = agentRecord(run);
    // Re-checked now: still open, nothing new sent into it, and not at work.
    if (!rec || rec.archivedAt) { console.log(`skip ${run.slice(0, 8)} ${title}: closed or gone meanwhile`); continue; }
    if ((rec.lastUserMessageAt ?? "") !== lastUser) { console.log(`KEEP ${run.slice(0, 8)} ${title}: a new message reached it since the plan`); continue; }
    const live = JSON.parse(paseo("inspect", run, "--json"));
    if ((live.Status ?? live.status) === "running" || ((live.PendingPermissions ?? live.pendingPermissions)?.length ?? 0) > 0) { console.log(`KEEP ${run.slice(0, 8)} ${title}: at work now`); continue; }
    paseo("archive", run, "--json");
    const after = agentRecord(run);
    if (!after?.archivedAt) { console.log(`FAILED ${run.slice(0, 8)} ${title}: not archived`); continue; }
    fs.appendFileSync(CLOSED, `${new Date().toISOString()}\t${task}\t${title}\t${run}\t${finished}\n`);
    console.log(`closed ${run.slice(0, 8)} ${title} (finished ${finished})`);
    closed += 1;
  }
  const left = rows.length - Math.min(batch, rows.length);
  console.log(`batch: closed ${closed}; ${left} planned runs left`);
}

if (apply) applyBatch();
else plan();
