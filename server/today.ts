// Builds the Today view the app renders.

import { isAway, onComputer, whoWasOffline } from "../shared/computers";
import type { BackfillState, NoticedItem, Reminder, TodayItem, TodayView } from "../shared/model";
import type { Suggestions } from "./noticing";
import { addDays, dayLabel, formatClock, formatLocalDate, localDateOf, longDate, timeLabel, weekdayOf, zonedToInstant, formatWhen } from "../shared/time";
import type { Config } from "./config";
import type { Store } from "./store";
import type { Reminders } from "./reminders";
import { billItem, billList } from "./bill-view";
import type { Feed } from "./bill-feed";
import { brief } from "./checkins";
import { basketToday, machineNow, waitingOnYou } from "./desk";
import { anyRuns } from "./runs";
import { askedIdOf, atPhrase, isOpen as isOpenTask, type Tasks } from "./tasks";
import { controlsOf, liveOf, questionOf } from "./supervision-view";
import { liveSeries, seriesItem } from "./series-view";

export interface Health {
  running: boolean;
  lastTickAt: number | null;
  connected: boolean;
  problems: string[];
}

function sourceLabel(r: Reminder): string | null {
  if (r.source.agentTitle) return `${r.source.agentTitle}${onComputer(r.source)}`;
  if (r.source.computer) return r.source.computer.name;
  if (r.source.via === "thread") return "hopkins";
  if (r.source.via === "today") return "Today";
  if (r.source.via === "import") return "history";
  return null;
}

/** "1 hour", "This evening, 7pm", "Tomorrow, 9am", "Monday, 9am": only the ones that make sense now. */
export function snoozeOptions(cfg: Config, now: number): { label: string; until: string }[] {
  const today = localDateOf(now, cfg.tz);
  const options = [{ label: "1 hour", until: "in 1h" }];
  const evening = zonedToInstant({ ...today, hour: cfg.evening.hour, minute: cfg.evening.minute }, cfg.tz);
  if (evening - now >= 60 * 60_000) {
    options.push({ label: `This evening, ${formatClock(cfg.evening.hour, cfg.evening.minute, cfg.clock)}`, until: "tonight" });
  }
  options.push({ label: `Tomorrow, ${formatClock(cfg.morning.hour, cfg.morning.minute, cfg.clock)}`, until: "tomorrow morning" });
  if (weekdayOf(addDays(today, 1)) !== 1) {
    options.push({ label: `Monday, ${formatClock(cfg.morning.hour, cfg.morning.minute, cfg.clock)}`, until: "next monday morning" });
  }
  return options;
}

// What is waiting on them lives with the rest of the desk's questions; recaps read it from here too.
export { waitingOnYou } from "./desk";

export interface NoticingView {
  suggestions: Suggestions;
  available: boolean;
  backfill: BackfillState;
}

/** How many noticed things Today carries (the deck's top card and two edges), and the most the review lists. */
const NOTICED_ON_TODAY = 3;
const NOTICED_MAX = 200;

/** The noticed things waiting for a decision, as the app shows them: the first `limit`. */
export function noticedItems(noticing: NoticingView | undefined, limit = NOTICED_MAX): NoticedItem[] {
  return (noticing?.suggestions.open() ?? []).slice(0, Math.min(limit, NOTICED_MAX)).map((s) => ({
    id: s.id,
    text: s.text,
    when: s.when,
    whenLabel: noticing!.suggestions.whenLabel(s),
    why: s.why,
    origin: s.origin,
    source: s.sourceTitle,
    scope: s.scope,
  }));
}

export function buildToday(store: Store, reminders: Reminders, cfg: Config, now: number, health: Health, noticing?: NoticingView, tasks?: Tasks, bills: Feed | null = null): TodayView {
  const recaps = store.recaps();
  const endOfToday = zonedToInstant({ ...addDays(localDateOf(now, cfg.tz), 1), hour: 0, minute: 0 }, cfg.tz);
  // "9am" today, "yesterday at 9am", "Sun 15 Nov at 9am": when something was due, as people say it.
  const spoken = (at: number) => {
    const day = dayLabel(at, cfg.tz, now);
    const time = timeLabel(at, cfg.tz, cfg.clock);
    return day === "Today" ? time : `${day === "Yesterday" ? "yesterday" : day} at ${time}`;
  };
  // Due and not delivered yet (paused, or the model is slow or down): it is waiting on them, not "next".
  const overdue = (r: Reminder) => r.state === "scheduled" && r.dueAt !== null && r.dueAt <= now;
  // Each check-in's record is worked out once per view, though it shows in two places.
  const briefs = new Map<string, ReturnType<typeof brief>>();
  const briefOf = (r: Reminder) => briefs.get(r.id) ?? (briefs.set(r.id, brief(r, now)), briefs.get(r.id)!);
  const billOf = (r: Reminder) => {
    const record = store.billOf(r.id);
    return record && billItem(record, bills, cfg, now);
  };
  const item = (r: Reminder, waitingNow = false, bill = billOf(r)): TodayItem => ({
    id: r.id,
    text: r.text,
    scope: r.scope,
    important: r.important,
    state: r.state,
    dueAt: r.dueAt,
    when: reminders.describeDue(r, now),
    repeat: reminders.describeRepeatOf(r),
    source: bill ? null : sourceLabel(r),
    firedAt: r.last?.firedAt ?? null,
    seen: r.last ? Boolean(r.last.seenAt) : null,
    late: Boolean(r.last?.late),
    day: r.dueAt !== null ? dayLabel(r.dueAt, cfg.tz, now) : null,
    time: r.dueAt !== null ? timeLabel(r.dueAt, cfg.tz, cfg.clock) : null,
    ask: r.ask ? briefOf(r) : null,
    // For what is waiting: the time that went out (a repeat's dueAt is already its next one).
    wasDue: waitingNow ? ((at) => (at === null ? null : spoken(at)))(overdue(r) ? r.dueAt : (r.last?.dueAt ?? null)) : null,
    until: r.until && !r.until.metAt
      ? { inARow: r.until.inARow, streak: r.until.streak, last: r.until.log.at(-1)?.note ?? null, met: r.until.log.at(-1)?.met ?? null }
      : null,
    ...(bill ? { bill } : {}),
  });
  const list = bills && billList(bills, cfg, now);
  const all = store.reminders();
  const waiting = waitingOnYou(all, now);
  const waitingIds = new Set(waiting.map((r) => r.id));
  const scheduled = all.filter((r) => r.state === "scheduled" && r.dueAt !== null && !waitingIds.has(r.id)).sort((a, b) => a.dueAt! - b.dueAt!);
  const today = scheduled.filter((r) => r.dueAt! < endOfToday);
  const upcoming = scheduled.filter((r) => r.dueAt! >= endOfToday).slice(0, 50);
  const someday = all.filter((r) => r.state === "someday").sort((a, b) => b.createdAt - a.createdAt);
  const recentlyClosed = all
    .filter((r) => (r.state === "done" || r.state === "dropped") && r.closedAt !== undefined && now - r.closedAt < 2 * 86_400_000)
    .sort((a, b) => b.closedAt! - a.closedAt!)
    .slice(0, 20);
  return {
    generatedAt: now,
    tz: cfg.tz,
    dateLabel: longDate(now, cfg.tz),
    date: formatLocalDate(localDateOf(now, cfg.tz)),
    waiting: waiting.map((r) => item(r, true)),
    today: today.map((r) => item(r)),
    upcoming: upcoming.map((r) => item(r)),
    someday: someday.map((r) => item(r)),
    recentlyClosed: recentlyClosed.map((r) => item(r)),
    // Every check-in still running, oldest first: the record of what they did and how they felt.
    rhythms: all
      .filter((r) => r.ask && r.state !== "done" && r.state !== "dropped")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => briefOf(r)),
    health: { ...health, threadAgentId: store.threadAgentId() },
    counts: { waiting: waiting.length, today: today.length },
    snoozeOptions: snoozeOptions(cfg, now),
    recaps: { morning: recaps.morning, evening: recaps.evening },
    // The deck shows the first card and the count: Today carries a few, the review asks for all.
    noticed: noticedItems(noticing, NOTICED_ON_TODAY),
    noticedCount: Math.min(NOTICED_MAX, noticing?.suggestions.open().length ?? 0),
    noticedKey: store.noticedKey(),
    noticing: { available: noticing?.available ?? false, backfill: noticing?.backfill ?? store.backfill() },
    // The brief stays on the host; the app gets what to show.
    // The list is capped, but never past what needs them or what is running: the badge, the hand
    // and the machine are counted from it.
    tasks: ((list) => {
      // A recurring task's runs are its row's: of the finished ones, only each series' latest is kept
      // here (its picked-up card opens it), so five runs a day never crowd out other tasks.
      const latest = new Set<string>();
      const trimmed = list.filter((t) => {
        if (!t.series || isOpenTask(t)) return true;
        if (latest.has(t.series.id)) return false;
        latest.add(t.series.id);
        return true;
      });
      const must = trimmed.filter((t) => t.state === "running" || t.state === "needs-you" || t.state === "missed");
      return [...must, ...trimmed.filter((t) => !must.includes(t))].slice(0, Math.max(30, must.length));
    })(tasks?.list(now) ?? []).map((t) => ({
      id: t.id,
      text: t.text,
      state: t.state,
      dueAt: t.dueAt,
      when: tasks!.describe(t, now),
      // Running: since when it has been working (an answer restarts that), not when it was due. Paused:
      // a group of its own on the table, never under a day it no longer keeps.
      day: t.state === "needs-you" && t.hold?.kind === "paused" ? "Paused" : dayLabel(t.state === "running" ? (t.startedAt ?? t.dueAt) : t.hold?.kind === "capacity" || isAway(t) ? now : t.dueAt, cfg.tz, now),
      // Queued for room, or for a computer that is away: no time of its own, it goes as soon as there is room or the computer is back.
      time:
        t.state === "scheduled" && isAway(t)
          ? `When ${t.computer!.name} is back`
          : t.state === "scheduled" && t.hold?.kind === "capacity"
          ? "When there is room"
          : t.state === "needs-you" && t.hold?.kind === "paused"
            ? "When you resume it"
            : timeLabel(t.state === "running" ? (t.startedAt ?? t.dueAt) : t.dueAt, cfg.tz, cfg.clock),
      report: (t.report ?? t.error ?? null)?.slice(0, 400) ?? null,
      ...(t.state === "needs-you" && t.unreported ? { unreported: true } : {}),
      agentId: t.agentId,
      ...(t.computer ? { computer: t.computer } : {}),
      ...(t.state === "missed" && t.away ? { absent: whoWasOffline(t) } : {}),
      scope: t.scope,
      retry: t.state === "scheduled" && t.retry ? { n: t.retry.n, of: t.retry.of, why: t.retry.why.slice(0, 300) } : null,
      ...(t.tries?.length ? { tries: t.tries.map((x) => ({ when: formatWhen(x.at, cfg.tz, now, cfg.clock), outcome: x.outcome, why: x.why.slice(0, 200) })) } : {}),
      live: liveOf(t, cfg, now),
      question: questionOf(t),
      // Whatever the card can be answered on (a question, or a stop without a word) has a mark.
      askedId: t.state === "needs-you" && t.agentId && !t.hold ? askedIdOf(t.report) : null,
      // Shown while it matters: under the question it answered, or while the run works on it (not one
      // that failed: the run is at work again, so they got through another way). An answer to an
      // earlier question is not shown under a new one.
      answer:
        t.answer && ((t.state === "running" && t.answer.state !== "failed") || (t.state === "needs-you" && t.answer.asked === askedIdOf(t.report)))
          ? { text: t.answer.text.slice(0, 600), state: (["sending", "sent", "picked-up", "failed"].includes(t.answer.state) ? t.answer.state : "sent") as "sending" | "sent" | "picked-up" | "failed", when: atPhrase(t.answer.at, cfg, now), error: t.answer.error ?? null }
          : null,
      controls: controlsOf(t),
      ...(t.runs?.length ? { runs: t.runs.map((r) => ({ when: formatWhen(r.startedAt, cfg.tz, now, cfg.clock), how: r.how, outcome: r.outcome ?? null, why: r.why ?? null, resumes: r.resumes?.length ?? 0 })) } : {}),
      ...(t.series ? { series: { id: t.series.id, at: t.series.at, time: timeLabel(t.series.at, cfg.tz, cfg.clock) } } : {}),
    })),
    machine: machineNow(store, cfg, noticing?.backfill ?? store.backfill(), now),
    ...basketToday(store, cfg, now),
    // The tasks above are only the last few days'; Runs keeps every run, so an empty desk can still lead there.
    hasRuns: anyRuns(store),
    series: liveSeries(store).map((s) => seriesItem(store, s, cfg, now)),
    ...(list?.rows.length ? { bills: list } : {}),
  };
}
