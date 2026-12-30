// Recurring tasks: "every day at 1am, 6am, 11am, 4pm and 9pm, refresh the cloud logins". A series
// keeps the brief and the rule. Each time it is due, hopkins makes an ordinary task of that time
// (one run, which the supervisor follows like any: resumed, retried, never started twice), so the
// rules of tasks hold for every run, and nothing for a later time exists before that time comes.
//
// The rules (docs/design/recurring.md):
// - A time missed while hopkins was offline runs late if it is within the grace (90 minutes by
//   default); otherwise it is skipped with a note. Several missed times are one skip: never doubled.
// - Single flight: if an earlier run of the series is still going (at work, about to start, being
//   picked up again, waiting for a reset, for room, a sign-in, a prerequisite, a permission or a
//   pause of theirs), this time is skipped with a note. A run that asked them something does not
//   hold the next one back (its run is idle; its question stays answerable). An earlier run's
//   pending retry gives way to the new run. A retry is never set for after the next run's time.
// - A series on another computer keeps the same rules: a time its computer cannot be reached at waits
//   for it within the grace, and is skipped after it. It never runs here instead.
// - Pause holds the series: the times in between are not run later. Cancel stops what is to come
//   and never touches past runs or one at work.
// - Quiet when healthy (opt-in): a done report that matches the series' pattern is kept on its row
//   and in Runs, and not told. Everything else is told as usual, and a run that needs them never
//   counts as quiet.

import { computerKey, isAway, onComputer, whoWasOffline } from "../shared/computers";
import type { Series, SeriesSkip, Source, Task } from "../shared/model";
import { describeTaskRepeat, joinList, nextTaskOccurrence, normalizeTimes, parseTaskRepeat, upcomingTimes, validateTaskRepeat, type RepeatWords, type TaskRepeat } from "../shared/series";
import { dayLabel, formatLocalIso, formatWhen, parseLocalIso, timeLabel, toLocal, zonedToInstant } from "../shared/time";
import { parseWhen, suggestTimes } from "../shared/when";
import type { Config } from "./config";
import type { Logger } from "./log";
import { errorText } from "./log";
import { newId, type Clock, type Reminders, type Result } from "./reminders";
import type { Store } from "./store";
import { isOpen, toldWhere, type CreateTaskInput, type Tasks } from "./tasks";
import { runName } from "./series-view";
import { quote } from "./prompts";

/** How late a run may still start after hopkins was offline at its time, unless the series says. */
export const DEFAULT_GRACE_MINUTES = 90;
/** Notes kept on a series about times it did not run. */
const KEEP_SKIPS = 30;
/** A run created more than this after its time ran late (it says so). */
const LATE_MS = 60_000;
/** At most this many times are looked at in one tick (a long outage of a minute series is worked off over a few ticks). */
const MAX_TIMES_PER_TICK = 10_000;

export interface CreateSeriesInput extends CreateTaskInput {
  /** The repeat: a phrase ("every day at 1am, 6am and 9pm", "on the 3rd of every month", "every 5 hours") or a rule. */
  repeat: string | TaskRepeat;
  /** Times of day, as a shortcut for several times a day ("01:00", "6am"): every day, unless the repeat names the days. */
  at?: string[];
  /** Quiet when healthy: a done report that starts with this (or matches it, written /like this/) is kept, not told. */
  quiet?: string;
  /** How late a run may still start after hopkins was offline at its time, in minutes (default 90). */
  graceMinutes?: number;
}

/** Where a run of a series stands, for single flight. */
export type Flight = "going" | "retry" | "idle" | "closed";

/**
 * - going: at work, about to start, or held in a way that carries on by itself or at their word
 *   (resuming, a reset, room, a sign-in, a prerequisite, a permission, a pause): the next time waits.
 * - retry: failed, and set to be tried again, with no run at work: the next run takes its place.
 * - idle: it asked them something (or stopped without a word): its run is idle; the next one starts.
 */
export function flightOf(task: Task): Flight {
  if (!isOpen(task)) return "closed";
  if (task.state === "running") return "going";
  if (task.state === "scheduled") return task.retry && !task.hold?.agentId && !task.agentId ? "retry" : "going";
  if (task.state === "needs-you") return task.hold ? "going" : "idle";
  return "idle";
}

/** Why the next time waits for a run that is still going, in a few words. */
function goingWhy(task: Task): string {
  if (isAway(task)) return `${task.computer!.name} was offline, with the previous run ${task.state === "running" ? "on it" : "waiting for it"}`;
  if (task.state === "needs-you" && task.hold?.kind === "paused") return "the previous run is paused";
  if (task.hold?.kind === "sign-in") return "the previous run waits for a sign-in";
  if (task.hold?.kind === "prereq") return "the previous run waits for a step only you can do";
  if (task.hold?.kind === "permission") return "the previous run waits for a permission";
  if (task.hold?.kind === "limit") return "the previous run waits for a usage limit to reset";
  if (task.hold?.kind === "capacity") return "the previous run is still waiting for room to start";
  return "the previous run was still going";
}

/** Whether a done report is quiet under the series' pattern: a prefix (any case), or a /regular expression/. */
export function quietMatch(pattern: string | undefined, report: string | undefined): boolean {
  const p = pattern?.trim();
  const text = (report ?? "").trim();
  if (!p || !text) return false;
  const re = /^\/(.+)\/([imsu]*)$/.exec(p);
  if (re) {
    try {
      return new RegExp(re[1]!, re[2]).test(text.slice(0, 4_000));
    } catch {
      return false;
    }
  }
  return text.toLowerCase().startsWith(p.toLowerCase());
}

export class SeriesBook {
  constructor(
    readonly store: Store,
    private readonly tasks: Tasks,
    private readonly reminders: Reminders,
    private readonly clock: Clock,
    private readonly config: () => Config,
    private readonly log: Logger,
    private readonly makeId: (prefix: string) => string = newId,
    /** Tells the user something about a series that is news but not a run's outcome (a time it skipped). */
    private readonly tell: (text: string, now: number) => void = () => {},
  ) {}

  get(id: string): Series | undefined {
    return this.store.getSeries(id);
  }

  /** Active and paused first (by their next time), then ended and cancelled ones of the last few days. */
  list(now = this.clock.now()): Series[] {
    const all = this.store.series();
    const live = all.filter((s) => s.state === "active" || s.state === "paused").sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
    const over = all.filter((s) => (s.state === "ended" || s.state === "cancelled") && now - (s.endedAt ?? s.updatedAt) < 3 * 86_400_000);
    return [...live, ...over];
  }

  /** Every run of a series kept whole (its tasks), oldest first. */
  runsOf(id: string): Task[] {
    return this.store
      .tasks()
      .filter((t) => t.series?.id === id)
      .sort((a, b) => (a.series!.at - b.series!.at) || a.createdAt - b.createdAt);
  }

  ruleOf(s: Series): { anchor: ReturnType<typeof parseLocalIso>; repeat: TaskRepeat } {
    return { anchor: parseLocalIso(s.anchor), repeat: s.repeat as TaskRepeat };
  }

  words(s: Series): RepeatWords {
    const anchor = parseLocalIso(s.anchor);
    return anchor ? describeTaskRepeat(s.repeat as TaskRepeat, anchor, this.config().clock) : { short: "repeats", times: null, full: "repeats" };
  }

  /** The next `n` times it will run (fewer when it ends). */
  preview(s: Series, n: number, after = this.clock.now()): number[] {
    const anchor = parseLocalIso(s.anchor);
    if (!anchor || s.state !== "active") return [];
    const from = Math.max(after, s.doneUpTo);
    const left = s.repeat.count !== undefined ? Math.max(0, s.repeat.count - s.runs) : Infinity;
    return upcomingTimes(anchor, s.repeat as TaskRepeat, from, s.tz, n, left);
  }

  graceMs(s: Series): number {
    return (s.graceMinutes ?? DEFAULT_GRACE_MINUTES) * 60_000;
  }

  // --- making one -----------------------------------------------------------------------------

  /** Reads the repeat (a phrase or a rule, plus `at`), or says what is wrong. */
  resolveRepeat(input: string | TaskRepeat | undefined, at: string[] | undefined): Result<{ repeat: TaskRepeat }> {
    let rule: TaskRepeat | null;
    if (input === undefined || input === null || (typeof input === "string" && !input.trim())) rule = at?.length ? { every: "day" } : null;
    else if (typeof input === "string") rule = parseTaskRepeat(input);
    else rule = { ...input };
    if (!rule) {
      return { ok: false, error: `couldn't read the repeat ${typeof input === "string" ? `"${input}"` : ""}. Try "every day at 01:00, 06:00 and 21:00" (or pass at), "weekdays", "every monday", "on the 3rd of every month", "every 5 hours" or "every 30 minutes"` };
    }
    if (at?.length) {
      if (rule.every === "minute" || rule.every === "hour") return { ok: false, error: "`at` (times of day) does not go with every hour or minute: use a repeat like \"daily\" with at" };
      const times = normalizeTimes(at);
      if (!times) return { ok: false, error: '`at` must be times of day like "06:00" or "9pm"' };
      rule = { ...rule, at: [...new Set([...(rule.at ?? []), ...times])].sort() };
    } else if (rule.at) {
      const times = normalizeTimes(rule.at);
      if (!times) return { ok: false, error: '`at` must be times of day like "06:00" or "9pm"' };
      rule = { ...rule, at: times };
    }
    const problem = validateTaskRepeat(rule);
    return problem ? { ok: false, error: `repeat: ${problem}` } : { ok: true, repeat: rule };
  }

  create(input: CreateSeriesInput, source: Source, scope: Parameters<Tasks["prepare"]>[2]): Result<{ series: Series; confirmation: string; duplicate?: boolean; next: number[] }> {
    const cfg = this.config();
    const now = this.clock.now();
    if (input.by?.trim()) return { ok: false, error: "a recurring task has no deadline: use the repeat's until (its last date) or count" };
    const base = this.tasks.prepare(input, source, scope);
    if (!base.ok) return base;
    const rule = this.resolveRepeat(input.repeat, input.at);
    if (!rule.ok) return rule;
    const repeat = rule.repeat;
    // Where it starts: the time they gave; with times of day (or an interval) and no time, from now.
    const ctx = this.reminders.whenContext(now);
    let anchorIso: string;
    if (input.when?.trim()) {
      const parsed = parseWhen(input.when, ctx);
      if (!parsed.ok) return { ok: false, error: `${parsed.reason}. Ask the user when it starts, offering these options`, needsTime: true, suggestions: parsed.suggestions ?? suggestTimes(undefined, ctx) };
      if (parsed.instant < now - 60_000) return { ok: false, error: "that start has already passed" };
      anchorIso = formatLocalIso(parsed.local);
    } else if (repeat.at?.length) {
      anchorIso = formatLocalIso({ ...toLocal(now, cfg.tz), second: 0 });
    } else {
      return { ok: false, error: "when is missing: say when the first run is (it also sets the time of day), or give the times with at. Ask the user; never guess", needsTime: true, suggestions: suggestTimes(undefined, ctx) };
    }
    const anchor = parseLocalIso(anchorIso)!;
    const first = nextTaskOccurrence(anchor, repeat, Math.max(now - 1, zonedToInstant(anchor, cfg.tz) - 1), cfg.tz);
    if (first === null) return { ok: false, error: "that repeat never comes round after the start (check until, and that there is such a day)" };
    let quiet: string | undefined;
    if (input.quiet?.trim()) {
      quiet = input.quiet.trim().slice(0, 200);
      const re = /^\/(.+)\/([imsu]*)$/.exec(quiet);
      if (re) {
        try {
          new RegExp(re[1]!, re[2]);
        } catch {
          return { ok: false, error: "quiet: that regular expression does not read" };
        }
      }
    }
    if (input.graceMinutes !== undefined && (!Number.isInteger(input.graceMinutes) || input.graceMinutes < 1 || input.graceMinutes > 1440)) {
      return { ok: false, error: "graceMinutes must be a whole number of minutes from 1 to 1440" };
    }
    // The same series asked for again (same words, same rule) is the one that exists: never a second copy.
    const same = this.store.series().find((s) => (s.state === "active" || s.state === "paused") && s.text === base.text && s.scope === scope && computerKey(s) === (input.place?.computer.id ?? "") && sameRule(s.repeat as TaskRepeat, repeat));
    if (same?.state === "paused") return { ok: false, error: `that recurring task already exists and is paused (${same.id}): resume it (action resume, id ${same.id}) instead of making another` };
    if (same) {
      const next = this.preview(same, 10, now);
      return { ok: true, series: same, duplicate: true, next, confirmation: `Already set: ${same.text}${onComputer(same)}, ${this.words(same).full}${same.nextAt ? `, next ${this.when(same.nextAt, now)}` : ""}. Nothing was added.` };
    }
    let sid = this.makeId("s");
    for (let i = 0; this.store.getSeries(sid) && i < 1_000; i++) sid = this.makeId("s");
    const series: Series = {
      id: sid,
      text: base.text,
      instructions: base.instructions,
      scope,
      tz: cfg.tz,
      cwd: base.cwd,
      repeat: repeat as Series["repeat"],
      anchor: anchorIso,
      state: "active",
      doneUpTo: first - 1,
      nextAt: first,
      runs: 0,
      skips: [],
      createdAt: now,
      updatedAt: now,
      source,
      ...(base.supervise ? { supervise: base.supervise } : {}),
      ...(input.keepOpen ? { keepOpen: true } : {}),
      ...(quiet ? { quiet } : {}),
      ...(input.graceMinutes !== undefined ? { graceMinutes: input.graceMinutes } : {}),
      ...(input.place ? { computer: input.place.computer } : {}),
    };
    this.store.putSeries(series);
    this.backstop(series, now);
    this.store.save();
    this.store.event("series-set", { id: series.id, scope, ...(series.computer ? { computer: series.computer.id } : {}) });
    const next = this.preview(series, 10, now);
    const words = this.words(series);
    return {
      ok: true,
      series,
      next,
      confirmation: `Recurring task set: ${series.text}, ${words.full}. First run ${this.when(first, now)}; hopkins starts an agent${onComputer(series)} each time and tells you ${toldWhere(source)} how it went${quiet ? ", except a healthy report it only keeps on its row" : ""}.`,
    };
  }

  // --- the heartbeat --------------------------------------------------------------------------

  /** Makes the run of each series whose time has come, skips what it must, and ends what is over. */
  tick(now: number): void {
    let changed = false;
    // What this tick skipped, and the retries it dropped, by series: told once, after the schedule
    // has moved (so "next run" is the real next one, and one note covers every skip of the tick).
    const skipped = new Map<string, SeriesSkip[]>();
    const dropped = new Map<string, Task[]>();
    const add = <T>(map: Map<string, T[]>, id: string, x: T) => map.set(id, [...(map.get(id) ?? []), x]);
    // Runs made but never started, now past the grace (hopkins went down between making and starting
    // one, or their computer cannot be reached): skipped, never run hours late. A retry that could not
    // run in time gives up the same way.
    for (const t of this.store.tasks()) {
      if (!t.series || t.state !== "scheduled" || t.hold || t.agentId) continue;
      const s = this.store.getSeries(t.series.id);
      const grace = s ? this.graceMs(s) : DEFAULT_GRACE_MINUTES * 60_000;
      if (now - t.dueAt <= grace) continue;
      if (t.retry) {
        this.store.putTask({ ...t, state: "failed", retry: undefined, finishedAt: now, updatedAt: now, error: t.error ?? `its retry did not run: ${whoWasOffline(t)} was offline at the time` });
        this.store.event("series-retry-dropped", { id: t.id, series: t.series.id });
        add(dropped, t.series.id, t);
      } else if (t.attempts === 0) {
        this.store.removeTask(t.id);
        if (s) {
          const skip = { at: t.series.at, why: `${whoWasOffline(t)} was offline then` };
          this.store.putSeries({ ...this.uncounted(s, now), skips: withSkip(s.skips, skip), updatedAt: now });
          add(skipped, s.id, skip);
        }
        this.store.event("series-skipped", { id: t.series.id, why: "offline" });
      } else continue;
      changed = true;
    }
    for (const s of this.store.series()) {
      if (s.state !== "active") continue;
      try {
        if (this.caughtUpByOlder(s, now)) changed = true;
        const current = this.store.getSeries(s.id)!;
        if (current.nextAt === null || current.nextAt > now) continue;
        const added: SeriesSkip[] = [];
        if (this.advance(current, now, added)) changed = true;
        for (const k of added) add(skipped, s.id, k);
      } catch (err) {
        this.log.warn("a recurring task could not be advanced", { series: s.id, error: errorText(err) });
      }
    }
    for (const id of new Set([...skipped.keys(), ...dropped.keys()])) {
      try {
        const s = this.store.getSeries(id);
        if (!s) continue;
        const next = s.state === "active" && s.nextAt !== null ? this.when(s.nextAt, now) : null;
        for (const t of dropped.get(id) ?? []) this.tell(`${quote(t.text)}: the retry of ${runName(t.series!.at, this.config(), now)} did not run (${whoWasOffline(t)} was offline then)${next ? `; the next run is ${next}` : ""}.`, now);
        const told = this.skipNote(s, skipped.get(id) ?? [], now);
        if (told !== s) {
          this.store.putSeries(told);
          changed = true;
        }
      } catch (err) {
        // A note that could not be told is not worth a tick: the schedule, the backstops and the save go on.
        this.log.warn("a recurring task's note could not be told", { series: id, error: errorText(err) });
      }
    }
    for (const s of this.store.series()) {
      try {
        if (this.backstop(this.store.getSeries(s.id) ?? s, now)) changed = true;
        if (this.takeBack(s, now)) changed = true;
      } catch (err) {
        this.log.warn("a recurring task's backstop could not be kept", { series: s.id, error: errorText(err) });
      }
    }
    if (changed) this.store.save();
  }

  /** A run that was made and never started is not one of its runs: `count` gets it back, and a series that ended on it goes on. */
  private uncounted(s: Series, now: number): Series {
    if (s.repeat.count === undefined) return s;
    const runs = Math.max(0, s.runs - 1);
    if (s.state !== "ended" || s.runs < s.repeat.count) return { ...s, runs };
    const anchor = parseLocalIso(s.anchor);
    const next = anchor ? nextTaskOccurrence(anchor, s.repeat as TaskRepeat, Math.max(now, s.doneUpTo), s.tz) : null;
    return next === null ? { ...s, runs } : { ...s, runs, state: "active", nextAt: next, endedAt: undefined, endedWhy: undefined };
  }

  // --- the backstop ----------------------------------------------------------------------------
  //
  // A pod restart can bring back an older hopkins (the image's), which cannot run a series: the
  // series would simply stop, silently, until someone noticed. So each live series keeps one dormant
  // one-off at its next time. This release never sees it (the store keeps it out of the task list).
  // An older one finds an ordinary scheduled task, runs it, and its brief says to do the job and keep
  // the schedule going as one-off tasks, as before series existed. When this release is back, those
  // one-offs (marked by the backstop's words and the series' id) are cancelled, and the series runs
  // on: one schedule, never two.
  //
  // A series on another computer has one too, but its brief does no job: an older hopkins knows no
  // other computers and would do it on this one. It only says that the job waits, and for what.

  /** Puts the backstop at the series' next time, or drops it when there is none. True when it changed. */
  private backstop(s: Series, now: number): boolean {
    const live = s.state === "active" && s.nextAt !== null;
    const current = this.store.backstopOf(s.id);
    if (!live) {
      if (!current) return false;
      this.store.setBackstop(s.id, null);
      return true;
    }
    const instructions = s.computer ? awayBackstopBrief(s, this.words(s)) : backstopBrief(s, this.words(s));
    if (current && current.dueAt === s.nextAt && current.instructions === instructions) return false;
    // Its own id, never one an ordinary task has (an older hopkins may have run an earlier backstop).
    let id = current?.id ?? this.makeId("t");
    for (let i = 0; !current && this.store.getTask(id) && i < 1_000; i++) id = this.makeId("t");
    this.store.setBackstop(s.id, {
      id,
      text: `${s.text} (backstop)`,
      instructions,
      scope: s.scope,
      state: "scheduled",
      tz: s.tz,
      dueAt: s.nextAt!,
      cwd: s.cwd,
      agentId: null,
      attempts: 0,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
      source: s.source,
      ...(s.supervise && !s.computer ? { supervise: s.supervise } : {}),
    });
    return true;
  }

  /**
   * Times an older hopkins already ran for this series while it was back (its backstop, and the
   * one-offs that backstop made): handled, so they are not run again. True when the series moved on.
   */
  private caughtUpByOlder(s: Series, now: number): boolean {
    // On another computer nothing was done meanwhile: its backstop only said so.
    if (s.computer) return false;
    let latest = s.doneUpTo;
    for (const t of this.store.tasks()) {
      // Only a run that really went, by when it started: one called off (by takeBack, or by them) is
      // not counted, nor the time of a retry it was waiting for, so a time it did not run stays the
      // series' to run (running one twice is better than missing one).
      if (t.series || t.state === "scheduled" || t.state === "cancelled" || t.state === "missed") continue;
      const ran = t.runs?.[0]?.startedAt ?? t.startedAt;
      if (ran === undefined || !this.fallbackOf(t, s)) continue;
      if (ran > latest && ran <= now) latest = ran;
    }
    if (latest === s.doneUpTo) return false;
    const anchor = parseLocalIso(s.anchor);
    const next = anchor ? nextTaskOccurrence(anchor, s.repeat as TaskRepeat, latest, s.tz) : null;
    this.store.putSeries({ ...s, doneUpTo: latest, nextAt: next, updatedAt: now });
    this.store.event("series-caught-up", { id: s.id });
    return true;
  }

  /**
   * Whether a task is this series' fallback: its backstop, or a one-off an older hopkins's run made
   * from it (by the name it was told to give, or the series' mark in the brief it was told to copy).
   */
  private fallbackOf(t: Task, s: Series): boolean {
    return t.dormant?.series === s.id || t.text === `${s.text} (backstop)` || (t.instructions.includes(BACKSTOP_HEAD) && t.instructions.includes(`(series ${s.id})`));
  }

  /** One-offs an older hopkins made from a backstop while it ran: this release runs the series again, so they are called off. */
  private takeBack(s: Series, now: number): boolean {
    let n = 0;
    for (const t of this.store.tasks()) {
      // No run of it at work or to carry on: waiting for its time, queued for room, between tries, or
      // blocked on a prerequisite. A run already going is left to finish.
      const idle = (t.state === "scheduled" && !t.agentId && !t.hold?.agentId) || (t.state === "needs-you" && t.hold?.kind === "prereq" && !t.agentId && !t.hold.agentId);
      if (t.series || !idle || !this.fallbackOf(t, s)) continue;
      this.store.putTask({ ...t, state: "cancelled", finishedAt: now, updatedAt: now, error: "hopkins runs the recurring task again" });
      this.store.event("series-took-back", { id: s.id, task: t.id });
      n++;
    }
    return n > 0;
  }

  /** One series whose time has come: run the latest time (or skip it), skip the ones before it, move on. */
  private advance(s: Series, now: number, added: SeriesSkip[] = []): boolean {
    const anchor = parseLocalIso(s.anchor);
    if (!anchor) return false;
    const repeat = s.repeat as TaskRepeat;
    const due: number[] = [];
    let t: number | null = s.nextAt;
    while (t !== null && t <= now && due.length < MAX_TIMES_PER_TICK) {
      due.push(t);
      t = nextTaskOccurrence(anchor, repeat, t, s.tz);
    }
    if (due.length === 0) return false;
    const latest = due.at(-1)!;
    let skips = s.skips;
    let runs = s.runs;
    let made: Task | null = null;
    // Each time before the latest went by while hopkins was away: one note for all of them.
    const offline = due.slice(0, -1);
    const late = now - latest;
    const caughtUp = due.length < MAX_TIMES_PER_TICK || t === null || t > now;
    if (late > this.graceMs(s) || !caughtUp) {
      skips = withSkip(skips, { at: due[0]!, why: "hopkins was offline then", ...(due.length > 1 ? { count: due.length } : {}) });
      added.push(skips.at(-1)!);
      this.store.event("series-skipped", { id: s.id, why: "offline", count: due.length });
    } else {
      if (offline.length) {
        skips = withSkip(skips, { at: offline[0]!, why: "hopkins was offline then", ...(offline.length > 1 ? { count: offline.length } : {}) });
        added.push(skips.at(-1)!);
        this.store.event("series-skipped", { id: s.id, why: "offline", count: offline.length });
      }
      const earlier = this.runsOf(s.id);
      const going = earlier.find((r) => flightOf(r) === "going");
      if (going) {
        skips = withSkip(skips, { at: latest, why: goingWhy(going) });
        added.push(skips.at(-1)!);
        this.store.event("series-skipped", { id: s.id, why: "single-flight", task: going.id });
      } else {
        // An earlier run's retry gives way: this run does the same job, now.
        for (const r of earlier.filter((x) => flightOf(x) === "retry")) {
          this.store.putTask({ ...r, state: "failed", retry: undefined, finishedAt: now, updatedAt: now });
          this.store.event("series-retry-replaced", { id: r.id, series: s.id });
        }
        made = this.occurrence(s, latest, now);
        runs += 1;
      }
    }
    const next = repeat.count !== undefined && runs >= repeat.count ? null : caughtUp ? nextTaskOccurrence(anchor, repeat, latest, s.tz) : t;
    const ended = next === null;
    const updated: Series = {
      ...s,
      doneUpTo: latest,
      nextAt: next,
      runs,
      skips,
      updatedAt: now,
      ...(made ? { lastRunAt: now } : {}),
      ...(ended ? { state: "ended" as const, endedAt: now, endedWhy: repeat.count !== undefined && runs >= repeat.count ? `it ran ${runs === 1 ? "once" : `${runs} times`}` : "its last date has passed" } : {}),
    };
    if (made) this.store.putTask(made);
    this.store.putSeries(updated);
    this.backstop(updated, now);
    if (made) {
      this.store.event("series-run", { id: s.id, task: made.id, late: made.lateFrom !== undefined });
      this.log.info("recurring task due", { series: s.id, task: made.id });
    }
    if (ended) this.store.event("series-ended", { id: s.id });
    return true;
  }

  /** The task for one time of the series: an ordinary task, linked to it. */
  private occurrence(s: Series, at: number, now: number): Task {
    const late = now - at > LATE_MS;
    // Its id comes from the series and its minute, so two hopkins processes that ever made the same run
    // would make the same task (and Paseo's start key, which carries it, one agent). An id taken
    // already (an extra run in the same minute) gets a fresh one: one id, one run.
    let id = `t_${s.id.slice(2)}${Math.floor(at / 60_000).toString(36)}`;
    for (let i = 0; this.store.getTask(id) && i < 1_000; i++) id = this.makeId("t");
    return {
      id,
      text: s.text,
      instructions: s.instructions,
      scope: s.scope,
      state: "scheduled",
      tz: s.tz,
      dueAt: late ? now : at,
      cwd: s.cwd,
      agentId: null,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      source: s.source,
      series: { id: s.id, at },
      ...(late ? { lateFrom: at } : {}),
      ...(s.supervise ? { supervise: s.supervise } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(s.thinking ? { thinking: s.thinking } : {}),
      ...(s.keepOpen ? { keepOpen: true } : {}),
      ...(s.computer ? { computer: s.computer } : {}),
    };
  }

  // --- controls -------------------------------------------------------------------------------

  /** Runs not started yet (this time's, or an earlier one's retry): called off when the series stops or pauses. */
  private callOff(s: Series, now: number, why: string): number {
    let n = 0;
    for (const t of this.runsOf(s.id)) {
      if (t.state !== "scheduled" || t.hold?.agentId || t.agentId) continue;
      this.store.putTask({ ...t, state: "cancelled", retry: undefined, hold: undefined, finishedAt: now, updatedAt: now, error: why });
      n++;
    }
    return n;
  }

  cancel(id: string): Result<{ series: Series; message: string }> {
    const s = this.store.getSeries(id);
    if (!s) return { ok: false, error: `no recurring task ${id}` };
    if (s.state === "cancelled" || s.state === "ended") return { ok: false, error: `that recurring task has already ${s.state === "ended" ? "ended" : "been cancelled"}` };
    const now = this.clock.now();
    this.callOff(s, now, "cancelled with its series");
    const next: Series = { ...s, state: "cancelled", nextAt: null, endedAt: now, endedWhy: "cancelled", updatedAt: now };
    this.store.putSeries(next);
    this.backstop(next, now);
    this.store.save();
    this.store.event("series-cancelled", { id });
    const working = this.runsOf(id).some((t) => t.state === "running");
    return { ok: true, series: next, message: `Stopped repeating: ${s.text}. Its runs so far are kept${working ? "; the one at work finishes as usual" : ""}.` };
  }

  pause(id: string): Result<{ series: Series; message: string }> {
    const s = this.store.getSeries(id);
    if (!s) return { ok: false, error: `no recurring task ${id}` };
    if (s.state !== "active") return { ok: false, error: `that recurring task is ${s.state}` };
    const now = this.clock.now();
    this.callOff(s, now, "its series was paused before it started");
    const next: Series = { ...s, state: "paused", pausedAt: now, updatedAt: now };
    this.store.putSeries(next);
    this.backstop(next, now);
    this.store.save();
    this.store.event("series-paused", { id });
    return { ok: true, series: next, message: `Paused: ${s.text}. No runs until you resume it${this.runsOf(id).some((t) => t.state === "running") ? "; the one at work finishes as usual" : ""}.` };
  }

  resume(id: string): Result<{ series: Series; message: string }> {
    const s = this.store.getSeries(id);
    if (!s) return { ok: false, error: `no recurring task ${id}` };
    if (s.state !== "paused") return { ok: false, error: `that recurring task is ${s.state}` };
    const now = this.clock.now();
    const anchor = parseLocalIso(s.anchor);
    // The times that went by while it was paused are not run later.
    const next = anchor ? nextTaskOccurrence(anchor, s.repeat as TaskRepeat, Math.max(now, s.doneUpTo), s.tz) : null;
    const updated: Series = { ...s, state: next === null ? "ended" : "active", pausedAt: undefined, doneUpTo: Math.max(now, s.doneUpTo), nextAt: next, updatedAt: now, ...(next === null ? { endedAt: now, endedWhy: "its last date has passed" } : {}) };
    this.store.putSeries(updated);
    this.backstop(updated, now);
    this.store.save();
    this.store.event("series-resumed", { id });
    return { ok: true, series: updated, message: next === null ? `${s.text} has no times left: its last date has passed.` : `Resumed: ${s.text}. Next run ${this.when(next, now)}.` };
  }

  /** An extra run now, unless one is still going (never two at once). The schedule stays as it is. */
  runNow(id: string): Result<{ series: Series; task: Task; message: string }> {
    const s = this.store.getSeries(id);
    if (!s) return { ok: false, error: `no recurring task ${id}` };
    if (s.state === "cancelled" || s.state === "ended") return { ok: false, error: `that recurring task has ${s.state === "ended" ? "ended" : "been cancelled"}` };
    const now = this.clock.now();
    const going = this.runsOf(id).find((t) => flightOf(t) === "going");
    if (going) return { ok: false, error: `${goingWhy(going).replace(/^the previous run/, "a run")}: open it, or wait for it to finish` };
    for (const r of this.runsOf(id).filter((x) => flightOf(x) === "retry")) this.store.putTask({ ...r, state: "failed", retry: undefined, finishedAt: now, updatedAt: now });
    const task = this.occurrence(s, now, now);
    // An extra run: the schedule (and its count) stays as it is.
    const updated: Series = { ...s, lastRunAt: now, updatedAt: now };
    this.store.putTask(task);
    this.store.putSeries(updated);
    this.store.save();
    this.store.event("series-run-now", { id, task: task.id });
    return { ok: true, series: updated, task, message: `Starting now: ${s.text} (an extra run; the schedule stays as it is${s.nextAt && s.state === "active" ? `, next ${this.when(s.nextAt, now)}` : ""}).` };
  }

  /**
   * A time it did not run is news once in a row: the first skip after each run it made is told (with
   * why, and the next run); the ones after it only show on its row, until it makes a run again.
   */
  private skipNote(s: Series, ks: readonly SeriesSkip[], now: number): Series {
    if (ks.length === 0) return s;
    // Told since the last run it made: the same streak. (A run made in the same tick as the told skip
    // came after it: the next skip starts a new streak.)
    if (s.skipToldAt !== undefined && s.skipToldAt > (s.lastRunAt ?? 0)) return s;
    const cfg = this.config();
    const name = (k: SeriesSkip) => `${runName(k.at, cfg, now)}${k.count && k.count > 1 ? ` and ${k.count - 1} more` : ""}`;
    const whys = [...new Set(ks.map((k) => k.why))];
    const what = whys.length === 1 ? `skipped ${joinList(ks.map(name))}: ${whys[0]}.` : `skipped ${joinList(ks.map((k) => `${name(k)} (${k.why})`))}.`;
    const next = s.state === "active" && s.nextAt !== null ? ` Next run ${this.when(s.nextAt, now)}.` : "";
    this.tell(`${quote(s.text)}: ${what}${next}`, now);
    return { ...s, skipToldAt: now };
  }

  /** Another run of the same series still going: why this one may not start now (single flight), else null. */
  busyBeside(task: Task): string | null {
    if (!task.series) return null;
    // At work, or about to start or carry on by itself; a run held for them (a sign-in, a pause) does not block another's Resume.
    const going = this.runsOf(task.series.id).find((t) => t.id !== task.id && (t.state === "running" || (t.state === "scheduled" && flightOf(t) === "going")));
    return going ? `Another run of ${quote(task.text)} is still going (${runName(going.series!.at, this.config(), this.clock.now())}): open it, or wait for it to finish.` : null;
  }

  /** The time of a series' next run, for a retry that must not land on or after it. */
  nextRunOf(task: Task): number | null {
    if (!task.series) return null;
    const s = this.store.getSeries(task.series.id);
    return s && s.state === "active" ? s.nextAt : null;
  }

  /** A run's series in words ("5 times a day, at 1am, 6am, 11am, 4pm and 9pm"), for its first message. */
  wordsFor(task: Task): string | null {
    const s = task.series ? this.store.getSeries(task.series.id) : undefined;
    return s ? this.words(s).full : null;
  }

  /** What a run's outcome message says of its series: the repeat, and the next run. */
  cueOf(task: Task): { words: string; nextAt: number | null } | null {
    const s = task.series ? this.store.getSeries(task.series.id) : undefined;
    return s ? { words: this.words(s).full, nextAt: s.state === "active" ? s.nextAt : null } : null;
  }

  /** Whether this outcome of a run is quiet: done, its series asks for quiet, and its report matches. */
  isQuiet(task: Task): boolean {
    if (!task.series || task.state !== "done" || task.unreported) return false;
    // A run they heard about (a retry notice, a question, a stall, a long wait), or answered, ends
    // with its outcome told: the story they were told gets its end.
    if (task.told !== undefined || task.tries?.length || task.answer) return false;
    const s = this.store.getSeries(task.series.id);
    return quietMatch(s?.quiet, task.report);
  }

  /** "4pm" today, else with its day ("tomorrow 1am", "Sun 3 Jan 2027, 10am"). */
  when(instant: number, now = this.clock.now()): string {
    const cfg = this.config();
    const w = formatWhen(instant, cfg.tz, now, cfg.clock);
    return w.startsWith("today ") ? w.slice(6) : w;
  }

  /** "today 4pm, 9pm, tomorrow 1am, 6am, 11am": a run of times, each day named once. */
  timesText(times: readonly number[], now = this.clock.now()): string {
    const cfg = this.config();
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
}

const BACKSTOP_HEAD = "This is the backstop of a recurring task";

/**
 * What a backstop's run is told: only an older hopkins ever starts it, so it does the job and keeps
 * the schedule going as one-off tasks until a hopkins that runs series is back.
 */
export function backstopBrief(s: Series, words: RepeatWords): string {
  const daily = s.repeat.every === "minute" || s.repeat.every === "hour" || s.repeat.every === "day" || Boolean(s.repeat.at?.length);
  return [
    `${BACKSTOP_HEAD} (series ${s.id}): "${s.text}", ${words.full}. hopkins 0.5.2 and later start every run of it themselves and never start this one-off. It runs only because an older hopkins came back (after a restart), which cannot run recurring tasks. So:`,
    `1. Do this run's job, exactly as the brief below says.`,
    `2. Keep the schedule going until a hopkins that runs recurring tasks is back: with the hopkins_task tool (action list, then create), make sure a scheduled one-off task exists for each of its times ${daily ? "in the next 72 hours" : "among its next three"}, named "${s.text} (backstop)" and with this whole text as its brief (this part included). Never create duplicates: match the exact name and time. If you do not have the tool, say so.`,
    `3. In your report, add one line: hopkins fell back to one-off tasks for this; once hopkins 0.5.2 or later is back, it cancels them and runs the recurring task again.`,
    ``,
    `The brief:`,
    s.instructions,
  ].join("\n");
}

/**
 * The same for a series on another computer: an older hopkins would run this here, where the job must
 * not be done. So it only tells the user, and makes nothing.
 */
export function awayBackstopBrief(s: Series, words: RepeatWords): string {
  const name = s.computer?.name ?? "another computer";
  return [
    `${BACKSTOP_HEAD} (series ${s.id}): "${s.text}", ${words.full}, on ${name}. It runs only because an older hopkins came back (after a restart), which cannot start work on another computer. The job must NOT be done on this one.`,
    `So do nothing: run no command, change no file, make no task or schedule. End at once with the report block, status done, saying: hopkins is back on an older version, which cannot start “${s.text}” on ${name}, so it does not run until hopkins 0.7 or later is back.`,
  ].join("\n");
}

/** Adds a note about times it did not run (the last 30 are kept). */
function withSkip(skips: readonly SeriesSkip[], skip: SeriesSkip): SeriesSkip[] {
  return [...skips, skip].slice(-KEEP_SKIPS);
}

/** Two rules alike, whatever order their fields were written in. */
export function sameRule(a: TaskRepeat, b: TaskRepeat): boolean {
  const norm = (r: TaskRepeat) => {
    const o = r as unknown as Record<string, unknown>;
    return JSON.stringify(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, o[k]]));
  };
  return norm(a) === norm(b);
}
