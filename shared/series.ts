// Recurring tasks: when a task that repeats is due, said in plain words, and read from what an
// agent writes. The same rule set as repeating reminders (shared/recurrence.ts), plus two things
// only tasks need: several times a day ("at": wall-clock times, so 9am stays 9am across DST), and
// an even interval of hours or minutes (absolute time: "every 5 hours" is five hours apart).

import { describeRepeat, nextOccurrence, parseRepeat, validateRepeat, type Repeat, type Weekday } from "./recurrence";
import { addDays, formatClock, localDateOf, parseLocalIso, zonedToInstant, compareDates, type ClockStyle, type LocalDateTime } from "./time";
import { parseTimeOfDay } from "./when";

export interface TaskRepeat {
  /** minute and hour: an even interval from the first time; day to year: as for reminders. */
  every: "minute" | "hour" | "day" | "week" | "month" | "year";
  interval?: number;
  on?: Weekday[];
  day?: number;
  nth?: Repeat["nth"];
  /** Several times on each day the rule comes round, local "HH:MM", in order (day, week, month and year rules only). */
  at?: string[];
  /** The last local date (inclusive) on which it may run. */
  until?: string;
  /** How many runs it starts, the first included (a time it skipped does not count). */
  count?: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Never more often than this: a run takes a while to start, and the host is small. */
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_TIMES_A_DAY = 24;

const pad = (n: number) => String(n).padStart(2, "0");

/** "1:00", "01:00", "1am", "13:30" → "01:00", "13:30"; null when it is not a time of day. */
export function normalizeTime(input: string): string | null {
  const t = parseTimeOfDay(input.trim());
  return t ? `${pad(t.hour)}:${pad(t.minute)}` : null;
}

/** The times of day, read and put in order, without repeats; null when one is unreadable. */
export function normalizeTimes(times: readonly string[]): string[] | null {
  const out: string[] = [];
  for (const raw of times) {
    const t = normalizeTime(raw);
    if (!t) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out.sort();
}

function hm(time: string): { hour: number; minute: number } {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return { hour: h, minute: m };
}

/** The rule as a plain reminder rule (for the days it comes round on): without the task-only fields. */
function dayRule(rule: TaskRepeat): Repeat {
  const { at: _at, count: _count, until: _until, ...rest } = rule;
  return rest as Repeat;
}

/** Checks a rule; returns what is wrong in a few words, or null. */
export function validateTaskRepeat(rule: TaskRepeat): string | null {
  if (rule.every === "minute" || rule.every === "hour") {
    if (rule.on || rule.day !== undefined || rule.nth) return "`on`, `day` and `nth` do not apply to an interval of hours or minutes";
    if (rule.at?.length) return "`at` (times of day) does not go with every hour or minute: list the times with every day instead";
    const n = rule.interval ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > (rule.every === "minute" ? 24 * 60 : 24 * 30)) return "interval must be a whole number of hours or minutes (at most 30 days)";
    if (rule.every === "minute" && n < MIN_INTERVAL_MINUTES) return `at most once every ${MIN_INTERVAL_MINUTES} minutes`;
  } else {
    const problem = validateRepeat(dayRule(rule));
    if (problem) return problem;
    if (rule.at !== undefined) {
      if (!Array.isArray(rule.at) || rule.at.length === 0) return "`at` needs at least one time of day";
      if (rule.at.length > MAX_TIMES_A_DAY) return `at most ${MAX_TIMES_A_DAY} times a day`;
      if (rule.at.some((t) => !/^\d{2}:\d{2}$/.test(t) || hm(t).hour > 23 || hm(t).minute > 59)) return '`at` times must be like "06:00" or "21:30"';
    }
  }
  if (rule.until && !parseLocalIso(rule.until)) return "until must be a date like 2027-03-01";
  if (rule.count !== undefined && (!Number.isInteger(rule.count) || rule.count < 1)) return "count must be a positive whole number";
  return null;
}

/**
 * The first time the series is due strictly after `after`, or null once it has ended (`until`).
 * `anchor` is where it starts: the first time is the first one at or after it. `count` is the
 * caller's (it counts runs, which only the caller knows).
 */
export function nextTaskOccurrence(anchor: LocalDateTime, rule: TaskRepeat, after: number, tz: string): number | null {
  const start = zonedToInstant(anchor, tz);
  const until = rule.until ? parseLocalIso(rule.until) : null;
  const ended = (instant: number) => until !== null && compareDates(localDateOf(instant, tz), until) > 0;
  if (rule.every === "minute" || rule.every === "hour") {
    const step = Math.max(1, Math.floor(rule.interval ?? 1)) * (rule.every === "minute" ? MINUTE : HOUR);
    const next = after < start ? start : start + (Math.floor((after - start) / step) + 1) * step;
    return ended(next) ? null : next;
  }
  const times = rule.at?.length ? rule.at.map(hm) : null;
  if (!times) {
    // One time a day it comes round: exactly a reminder's rule (it keeps the anchor's time of day).
    const plain: Repeat = { ...dayRule(rule), ...(rule.until ? { until: rule.until } : {}) };
    const next = nextOccurrence(anchor, plain, Math.max(after, start - 1), tz);
    return next ? next.instant : null;
  }
  // Several times a day: the days come from the rule (anchored at the start's midnight), the times from `at`.
  const midnight: LocalDateTime = { year: anchor.year, month: anchor.month, day: anchor.day, hour: 0, minute: 0 };
  const rules = dayRule(rule);
  // From the day before `after` (a later time that day may still be ahead), never before the start.
  let probe = Math.max(zonedToInstant({ ...addDays(localDateOf(Math.max(after, start), tz), -1), hour: 0, minute: 0 }, tz) - 1, zonedToInstant(midnight, tz) - 1);
  for (let guard = 0; guard < 4_000; guard++) {
    const day = nextOccurrence(midnight, rules, probe, tz);
    if (!day) return null;
    const date = localDateOf(day.instant, tz);
    if (until && compareDates(date, until) > 0) return null;
    for (const t of times) {
      const instant = zonedToInstant({ ...date, hour: t.hour, minute: t.minute }, tz);
      if (instant > after && instant >= start) return instant;
    }
    probe = day.instant;
  }
  return null;
}

/** The next `n` times after `after` (fewer when it ends), for previews and checks. */
export function upcomingTimes(anchor: LocalDateTime, rule: TaskRepeat, after: number, tz: string, n: number, runsLeft = Infinity): number[] {
  const out: number[] = [];
  let at = after;
  while (out.length < Math.min(n, runsLeft)) {
    const next = nextTaskOccurrence(anchor, rule, at, tz);
    if (next === null) break;
    out.push(next);
    at = next;
  }
  return out;
}

/** "11am, 4pm and 9pm". */
export function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Several times a day, evenly spaced round the clock ("every 6 hours"): the gap in hours, else null. */
function evenHours(times: readonly string[]): number | null {
  if (times.length < 2) return null;
  const minutes = times.map((t) => hm(t).hour * 60 + hm(t).minute);
  const gap = (24 * 60) / minutes.length;
  if (!Number.isInteger(gap) || gap % 60 !== 0) return null;
  for (let i = 1; i < minutes.length; i++) if (minutes[i]! - minutes[i - 1]! !== gap) return null;
  return gap / 60;
}

const NUMBER_WORDS = ["", "once", "twice", "3 times", "4 times", "5 times", "6 times", "7 times", "8 times", "9 times", "10 times", "11 times", "12 times"];

export interface RepeatWords {
  /** For a row beside its time: "5 times a day", "every 5 hours", "on the 3rd of every month". */
  short: string;
  /** Its times of day, when it has several: "1am, 6am, 11am, 4pm and 9pm"; else null. */
  times: string | null;
  /** The whole of it, for a sentence: "5 times a day, at 1am, 6am, 11am, 4pm and 9pm". */
  full: string;
}

/**
 * The repeat in plain words, the honest way: times that are not evenly spaced are "5 times a day"
 * (with the times), never "every 5 hours"; a monthly one reads as a reminder's does.
 */
export function describeTaskRepeat(rule: TaskRepeat, anchor: LocalDateTime, style: ClockStyle = "12h"): RepeatWords {
  const tail = [rule.until ? (() => {
    const u = parseLocalIso(rule.until!);
    return u ? `until ${u.day} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][u.month - 1]} ${u.year}` : "";
  })() : "", rule.count ? (rule.count === 1 ? "once" : `${rule.count} times in all`) : ""].filter(Boolean);
  const withTail = (s: string) => (tail.length ? `${s}, ${tail.join(", ")}` : s);
  if (rule.every === "minute" || rule.every === "hour") {
    const n = Math.max(1, Math.floor(rule.interval ?? 1));
    const unit = rule.every;
    const short = n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
    return { short: withTail(short), times: null, full: withTail(short) };
  }
  const times = rule.at ?? [];
  if (times.length <= 1) {
    const at = times.length === 1 ? { ...anchor, ...hm(times[0]!) } : anchor;
    const full = describeRepeat(dayRule(rule), at, style);
    const clock = ` at ${formatClock(at.hour, at.minute, style)}`;
    const short = full.endsWith(clock) ? full.slice(0, -clock.length) : full;
    return { short: withTail(short), times: null, full: withTail(full) };
  }
  // Which days: "" for every day, " on weekdays", " on the 3rd of every month", …
  const days = describeRepeat(dayRule(rule), { ...anchor, hour: 0, minute: 0 }, style).replace(/ at \d.*$/, "");
  const which =
    days === "every day" ? "" : /^every \d/.test(days) ? `, ${days}` : days.startsWith("every ") ? ` on ${days.slice(6) === "weekday" ? "weekdays" : days.slice(6)}` : ` ${days}`;
  const list = joinList(times.map((t) => formatClock(hm(t).hour, hm(t).minute, style)));
  const even = which === "" ? evenHours(times) : null;
  const count = NUMBER_WORDS[times.length] ?? `${times.length} times`;
  const short = even ? `every ${even} hours` : `${count} a day${which}`;
  return { short: withTail(short), times: list, full: withTail(`${short}, at ${list}`) };
}

/**
 * Reads a repeat an agent wrote: everything hopkins_remind takes ("daily", "weekdays", "on the 3rd
 * of every month"), and "every 5 hours", "hourly", "every 2 minutes", "daily at 1am, 6am and 9pm",
 * "5 times a day at 01:00, 06:00, 11:00, 16:00 and 21:00".
 */
export function parseTaskRepeat(input: string): TaskRepeat | null {
  const s = input.toLowerCase().trim().replace(/\s+/g, " ").replace(/[.!]$/, "");
  let m: RegExpExecArray | null;
  if (/^(hourly|every hour|each hour|once an hour)$/.test(s)) return { every: "hour" };
  if ((m = /^every (\d+|other|two|three|four|five|six|eight|twelve) (hours?|hrs?|h)$/.exec(s))) {
    const n = m[1] === "other" ? 2 : Number.isNaN(Number(m[1])) ? ({ two: 2, three: 3, four: 4, five: 5, six: 6, eight: 8, twelve: 12 } as Record<string, number>)[m[1]!]! : Number(m[1]);
    return { every: "hour", interval: n };
  }
  if (/^(every minute|each minute)$/.test(s)) return { every: "minute" };
  if ((m = /^every (\d+) (minutes?|mins?|m)$/.exec(s))) return { every: "minute", interval: Number(m[1]) };
  // "… at 1am, 6am and 9pm": the times of day, and the days from the rest.
  if ((m = /^(.*?)\s*\bat\s+(.+)$/.exec(s))) {
    const times = normalizeTimes(m[2]!.split(/\s*(?:,|\band\b|&|\/)\s*/).filter(Boolean));
    if (!times) return null;
    const head = m[1]!.replace(/^\d+ times (a|per) day\b\s*/, "").replace(/^(several|many) times (a|per) day\b\s*/, "").trim();
    const days: Repeat | null = head === "" || head === "every day" || head === "daily" ? { every: "day" } : parseRepeat(head);
    if (!days) return null;
    return times.length ? { ...days, at: times } : null;
  }
  const plain = parseRepeat(s);
  return plain ? { ...plain } : null;
}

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
