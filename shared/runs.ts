// Runs: the agents hopkins starts to do tasks, findable by name. Each used to sit in a hidden window
// of its own, named after its folder ("personal"), and a search listed a dozen of those, told apart
// only by their age. A run is now a tab in its folder's workspace, named after its task, and the
// app lists every run in one place.

import { z } from "zod";
import { ComputerSchema, ScopeSchema, TaskStateSchema } from "./model";

/** Long enough to say which task it is in a search result; a sidebar row shortens it further itself. */
export const RUN_TITLE_MAX = 72;

/**
 * How a run is named in Paseo: its task in the user's own words, on one line, cut at a word (never
 * mid-word) when it is long. Search and History match these words, so they are the task's.
 */
export function runTitle(text: string, max = RUN_TITLE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "hopkins task";
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  // A single very long word is cut where it must be; otherwise at the last whole word.
  const cut = space >= max / 2 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:.!?(\-–—]+$/u, "")}…`;
}

export const RunSchema = z.object({
  /** The task's id. */
  id: z.string(),
  /** The run's name in Paseo (its tab's title, without the try): what a search for it matches. */
  title: z.string(),
  state: TaskStateSchema,
  /** needs-you without a question: it stopped without saying how it went. */
  unreported: z.boolean().optional(),
  /** The run to open: the task's latest try. */
  agentId: z.string(),
  /** When this try started (or, for one kept only in the archive, when it was due). */
  at: z.number(),
  /** That time as people say it ("today 11:13am", "yesterday 10:57pm", "Tue 24 Nov, 4:56pm"). */
  when: z.string(),
  /** The time of day alone ("11:13am"), for a list already grouped by day. */
  time: z.string(),
  /** The day it ran, as people say it ("Today", "Yesterday", "Tuesday", "Tue 24 Nov"), for grouping. */
  day: z.string(),
  /** The run's own report, shortened: the question it asks, or how it went. Shown as data. */
  report: z.string().nullable(),
  scope: ScopeSchema,
  /** You typed into it, so it is yours: its tab stays open when it is done. */
  yours: z.boolean().optional(),
  /** Its task's earlier tries (retries, fresh resumes), oldest first: each opens from here once its tab is closed. */
  tries: z.array(z.object({ agentId: z.string(), time: z.string() })).optional(),
  /** While it works or waits: how it is doing, in one line ("3h 12m · last activity 2 min ago"), and whether it is quiet or stalled. */
  live: z.string().nullable().optional(),
  liveState: z.string().nullable().optional(),
  /** A recurring task: all its runs are this one entry (the one that matters most now on its face). */
  series: z.object({ id: z.string(), repeat: z.string(), runs: z.number() }).optional(),
  /** The computer it is on, when that is another one connected to this Paseo (absent: hopkins's own). */
  computer: ComputerSchema.optional(),
  /** It did not start at its time: whose absence that was, when not hopkins's own ("heron"). */
  absent: z.string().optional(),
  /** Its other runs, newest first: each opens from here. */
  earlier: z.array(z.object({ id: z.string(), agentId: z.string(), when: z.string(), state: TaskStateSchema, report: z.string().nullable() })).optional(),
});
export type Run = z.infer<typeof RunSchema>;

export const RunsViewSchema = z.object({
  generatedAt: z.number(),
  tz: z.string(),
  /** Newest first. */
  runs: z.array(RunSchema),
  /** The last seven days in numbers: tasks, done, didn't work, how long they took, resumes. */
  metrics: z.string().nullable().optional(),
});
export type RunsView = z.infer<typeof RunsViewSchema>;

export interface RunGroups {
  /** It asked them something, or stopped without saying how it went: theirs to look at first. */
  needsYou: Run[];
  working: Run[];
  /** Done, didn't work, cancelled or missed, newest first. */
  finished: Run[];
}

/** The order the Runs screen shows them in: what needs them, then what is working, then the rest; newest first in each. */
export function groupRuns(runs: readonly Run[]): RunGroups {
  const newest = [...runs].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  // Between tries (picked up again soon, waiting for a reset or for room) and paused are still under
  // way: they sit with the working ones, each saying why it waits.
  const paused = (r: Run) => r.state === "needs-you" && r.liveState === "paused";
  const working = (r: Run) => r.state === "running" || r.state === "scheduled" || paused(r);
  return {
    needsYou: newest.filter((r) => r.state === "needs-you" && !paused(r)),
    working: newest.filter(working),
    finished: newest.filter((r) => r.state !== "needs-you" && !working(r)),
  };
}

/** Runs whose name (or report) has every word of the query, in any order; the query as typed. */
export function filterRuns(runs: readonly Run[], query: string): Run[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...runs];
  return runs.filter((r) => {
    const hay = `${r.title} ${r.computer?.name ?? ""} ${r.report ?? ""} ${(r.earlier ?? []).map((e) => e.report ?? "").join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const number = (n: number) => (n < NUMBERS.length ? NUMBERS[n]! : String(n));
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Whether every run under way is at work. Some may be waiting (for a reset, for room, paused) or
 * stalled: then "working" would overstate it, and "under way" is what is true of all of them.
 */
export function allAtWork(working: readonly Run[]): boolean {
  return working.every((r) => r.state === "running" && r.liveState !== "stalled" && r.liveState !== "away");
}

/** One sentence that answers "does a run need me?", from the same groups the screen shows. */
export function runsHeadline(groups: RunGroups): { title: string; detail: string | null } {
  const { needsYou, working, finished } = groups;
  if (needsYou.length + working.length + finished.length === 0) {
    return { title: "No runs yet.", detail: "When hopkins does something for you at a set time, the agent it starts is listed here." };
  }
  const verb = allAtWork(working) ? "working" : "under way";
  const workingLine = working.length === 0 ? null : working.length === 1 ? `One more is ${verb}.` : `${capital(number(working.length))} more are ${verb}.`;
  if (needsYou.length === 1) return { title: "A run needs you.", detail: workingLine };
  if (needsYou.length > 1) return { title: `${capital(number(needsYou.length))} runs need you.`, detail: workingLine };
  if (working.length === 1) return { title: `One run is ${verb}.`, detail: null };
  if (working.length > 1) return { title: `${capital(number(working.length))} runs are ${verb}.`, detail: null };
  return { title: "Nothing is running.", detail: null };
}

/** What the second line says; a run you took over says so first (its tab stays open). */
export function runLine(run: Run): { text: string | null; tone: "muted" | "warning" } {
  const line = stateLine(run);
  return run.yours ? { ...line, text: line.text ? `You took it over · ${line.text}` : "You took it over: its tab stays open." } : line;
}

/** The question it asks, how it went, or since when it has been working. */
function stateLine(run: Run): { text: string | null; tone: "muted" | "warning" } {
  // A pause or a permission says what it waits for (its line: "Paused at …"); a sign-in or a missing
  // prerequisite says the exact step, which its report holds.
  if (run.state === "needs-you") return { text: run.live && (run.liveState === "paused" || run.liveState === "permission") ? run.live : run.unreported ? "It stopped without saying how it went." : run.report, tone: "muted" };
  if (run.state === "scheduled" && run.live) return { text: run.live, tone: "muted" };
  // At work: how it is doing; quiet or stalled says so first, and a stall is worth a look.
  if (run.state === "running") return run.liveState === "away" ? { text: run.live ?? null, tone: "muted" } : { text: run.live ? `${run.liveState === "stalled" ? "Stalled · " : run.liveState === "quiet" ? "Quiet · " : ""}${run.live}` : null, tone: run.liveState === "stalled" ? "warning" : "muted" };
  // Done is how most runs end, so it says nothing extra; the ones that didn't work say so.
  if (run.state === "failed") return { text: `Didn't work${run.report ? `: ${run.report}` : "."}`, tone: "warning" };
  if (run.state === "cancelled") return { text: `Cancelled${run.report ? `: ${run.report}` : "."}`, tone: "muted" };
  if (run.state === "missed") return { text: `Didn't start: ${run.absent ?? "hopkins"} was offline at the time.`, tone: "muted" };
  return { text: run.report, tone: "muted" };
}

/** The row's label, as on Today: its time ("12:24pm"; "Yesterday 10:57pm" another day), or since when it has been at work. */
export function runLabel(run: Pick<Run, "state" | "day" | "time">): string {
  const at = run.day === "Today" ? run.time : `${run.day} ${run.time}`;
  const said = /^(Yesterday|Tomorrow) /.test(at) ? at.charAt(0).toLowerCase() + at.slice(1) : at;
  return run.state === "running" ? `Since ${said}` : at;
}

/** Bold is for a question waiting on them; a pause, a sign-in or a permission says so in its line. */
export function runAsks(run: Run): boolean {
  return run.state === "needs-you" && !run.unreported && (!run.liveState || run.liveState === "working");
}

/** The task whose run the app's focused composer belongs to (a run carries its task id in Paseo's metadata), or null. */
export function focusedTask(composers: readonly { context?: string; agent?: { metadata?: Readonly<Record<string, unknown>> } }[]): string | null {
  for (const c of composers) {
    const id = c.context === "agent" ? c.agent?.metadata?.["hopkins.task"] : undefined;
    if (typeof id === "string" && /^t_[a-z0-9]{1,40}$/i.test(id)) return id;
  }
  return null;
}
