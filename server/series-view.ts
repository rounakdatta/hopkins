// Recurring tasks as every view shows them: one row at the next run, with the repeat in plain
// words and how the last run went; one card per day in Day, Week and Month; one entry in Runs; one
// line in the daily notes and in hopkins_task list. Built from the store alone, so every view
// says the same thing in the same words.

import type { Series, SeriesItem, Task } from "../shared/model";
import { describeTaskRepeat, joinList, nextTaskOccurrence, type RepeatWords, type TaskRepeat } from "../shared/series";
import { dayLabel, formatWhen, parseLocalIso, timeLabel } from "../shared/time";
import type { Config } from "./config";
import type { Store } from "./store";
import { isOpen } from "./tasks";

export function wordsOf(s: Series, cfg: Config): RepeatWords {
  const anchor = parseLocalIso(s.anchor);
  return anchor ? describeTaskRepeat(s.repeat as TaskRepeat, anchor, cfg.clock) : { short: "repeats", times: null, full: "repeats" };
}

/** "11am" today, "yesterday 9pm", "tomorrow 1am", "Sun 3 Jan 2027, 10am". */
export function whenText(instant: number, cfg: Config, now: number): string {
  const w = formatWhen(instant, cfg.tz, now, cfg.clock);
  return w.startsWith("today ") ? w.slice(6) : w;
}

/** The times it runs between two instants (after `now`), as long as it is active; at most `max`. */
export function timesBetween(s: Series, start: number, end: number, now: number, max = 200): number[] {
  if (s.state !== "active" || s.nextAt === null) return [];
  const anchor = parseLocalIso(s.anchor);
  if (!anchor) return [];
  const left = s.repeat.count !== undefined ? Math.max(0, s.repeat.count - s.runs) : Infinity;
  const out: number[] = [];
  let t: number | null = s.nextAt;
  let n = 0;
  while (t !== null && t < end && out.length < max && n < left) {
    if (t >= start && t > now) out.push(t);
    n += 1;
    t = nextTaskOccurrence(anchor, s.repeat as TaskRepeat, t, s.tz);
  }
  return out;
}

/** "11am, 4pm and 9pm". */
export const joinTimes = joinList;

/**
 * A report in a few words, for "last run 6am: all healthy": its first line, without a short label
 * of its own ("Lyric auth: all healthy" → "all healthy"), cut at a word.
 */
export function fewWords(text: string | null | undefined, max = 90): string | null {
  const first = (text ?? "")
    .split("\n")
    .map((l) => l.replace(/^[\s>*•-]+/, "").trim())
    .find(Boolean);
  if (!first) return null;
  const m = /^([^:]{2,40}):\s+(.+)$/.exec(first);
  let line = m && m[1]!.trim().split(/\s+/).length <= 4 ? m[2]! : first;
  line = line.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut.slice(0, max)).replace(/[\s,;:.–-]+$/, "")}…`;
}

/** Every run of a series kept whole, newest first. */
export function runsOfSeries(store: Store, id: string): Task[] {
  return store
    .tasks()
    .filter((t) => t.series?.id === id)
    .sort((a, b) => b.series!.at - a.series!.at || b.createdAt - a.createdAt);
}

/** How a run of a series went, as a word the views share. */
export function runOutcome(t: Task): string {
  if (t.state === "needs-you" && t.unreported) return "stopped";
  return t.state;
}

/** Its line: the report in a few words; for one that did not work, why. */
export function runLine(t: Task): string | null {
  if (t.state === "running") return null;
  return fewWords(t.report ?? t.error);
}

export function controlsOfSeries(s: Series, runs: readonly Task[]): SeriesItem["controls"] {
  const live = s.state === "active" || s.state === "paused";
  return {
    pause: s.state === "active",
    resume: s.state === "paused",
    cancel: live,
    runNow: live && !runs.some((t) => isOpen(t) && !(t.state === "needs-you" && !t.hold)),
  };
}

/** One recurring task, as the Today screen shows it. */
export function seriesItem(store: Store, s: Series, cfg: Config, now: number): SeriesItem {
  const words = wordsOf(s, cfg);
  const runs = runsOfSeries(store, s.id);
  const lastRun = runs.find((t) => t.state !== "scheduled" || t.retry) ?? null;
  const lastSkip = s.skips.at(-1) ?? null;
  const running = runs.find((t) => t.state === "running") ?? null;
  // The newest of the two: a time it skipped after the last run says more than that run.
  const runAt = lastRun ? (lastRun.series?.at ?? lastRun.dueAt) : -Infinity;
  const last: SeriesItem["last"] =
    lastSkip && lastSkip.at > runAt
      ? { kind: "skip", at: lastSkip.at, when: whenText(lastSkip.at, cfg, now), outcome: "skipped", line: lastSkip.count && lastSkip.count > 1 ? `${lastSkip.why} (${lastSkip.count} times)` : lastSkip.why, taskId: null }
      : lastRun
        ? { kind: "run", at: runAt, when: whenText(runAt, cfg, now), outcome: runOutcome(lastRun), line: runLine(lastRun), taskId: lastRun.id }
        : null;
  const next = s.state === "active" && s.nextAt !== null ? s.nextAt : null;
  const upcoming = next !== null ? timesBetween(s, now, Infinity, now - 1, 5) : [];
  return {
    id: s.id,
    text: s.text,
    scope: s.scope,
    state: s.state,
    repeat: words.short,
    times: words.times,
    nextAt: next,
    day: next !== null ? dayLabel(next, cfg.tz, now) : null,
    time: next !== null ? timeLabel(next, cfg.tz, cfg.clock) : null,
    next: next !== null ? whenText(next, cfg, now) : null,
    last,
    running: running ? { taskId: running.id, since: timeLabel(running.startedAt ?? running.dueAt, cfg.tz, cfg.clock) } : null,
    runs: s.runs,
    quiet: Boolean(s.quiet),
    controls: controlsOfSeries(s, runs),
    recent: runs
      .filter((t) => t.state !== "scheduled" || t.retry)
      .slice(0, 8)
      .map((t) => ({ taskId: t.id, at: t.series!.at, when: whenText(t.series!.at, cfg, now), outcome: runOutcome(t), line: runLine(t), agentId: t.agentId })),
    skips: [...s.skips].reverse().slice(0, 5).map((k) => ({ when: whenText(k.at, cfg, now), why: k.why, count: k.count ?? 1 })),
    upcoming: upcoming.length ? spokenTimes(upcoming, cfg, now) : null,
  };
}

/** "today 4pm, 9pm, tomorrow 1am, 6am": a run of times, each day named once. */
export function spokenTimes(times: readonly number[], cfg: Config, now: number): string {
  let lastDay = "";
  return times
    .map((t) => {
      const day = dayLabel(t, cfg.tz, now);
      const time = timeLabel(t, cfg.tz, cfg.clock);
      if (day === lastDay) return time;
      lastDay = day;
      return `${day === "Today" ? "today" : day === "Tomorrow" ? "tomorrow" : day} ${time}`;
    })
    .join(", ");
}

/** The series shown on Today: active and paused ones. */
export function liveSeries(store: Store): Series[] {
  return store.series().filter((s) => s.state === "active" || s.state === "paused");
}

/** One line for hopkins_task list: what it does, when, and how the last run went. */
export function seriesLine(store: Store, s: Series, cfg: Config, now: number, quote: (t: string) => string): string {
  const item = seriesItem(store, s, cfg, now);
  const words = wordsOf(s, cfg);
  const state =
    s.state === "active"
      ? item.next
        ? `next ${item.next}`
        : "no time left"
      : s.state === "paused"
        ? "paused"
        : s.state === "ended"
          ? `ended (${s.endedWhy ?? "done"})`
          : "cancelled";
  const last = item.running
    ? `running since ${item.running.since}`
    : item.last
      ? item.last.kind === "skip"
        ? `skipped ${item.last.when}: ${item.last.line}`
        : `last run ${item.last.when}: ${item.last.outcome}${item.last.line ? ` (${quote(item.last.line)})` : ""}`
      : "no runs yet";
  return `- ${s.id} · ${quote(s.text)} · repeats ${words.full} · ${state} · ${last} · ${s.runs} ${s.runs === 1 ? "run" : "runs"}${s.quiet ? " · quiet when healthy" : ""}`;
}
