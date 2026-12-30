// A task's run is a tab in the user's workspace. Left open, every finished run stays a tab, and on
// 30 Nov 2026 the "personal" workspace held 126 of them. So once a task's work is done, and its
// report has reached the hopkins conversation, hopkins closes its runs' tabs.
//
// Closing is archiving, the same thing the tab's own close button does in Paseo (close_items and
// archive_agent both go through archiveAgentForClose): the chat, its history and its files stay,
// its idle process is let go, and it is listed and opened as before (Runs, History, search). A
// message typed into it brings its tab back. The plugin API has no other way to close a tab.
//
// It never closes what may still matter: a run whose task is not done (working, quiet, stalled,
// waiting, needs you, didn't work, stopped), a run at work or with a question or permission
// pending, a run the user typed into (theirs now: kept for good), a tab in view (or seen in the
// last two minutes), anything hopkins did not start for that task (by Paseo's labels and hopkins's
// own task store, never by a tab's name), and the hopkins conversation itself.

import { computerKey } from "../shared/computers";
import type { Delivery, RunRecord, Task } from "../shared/model";
import { runTitle } from "../shared/runs";
import type { Config } from "./config";
import { errorText, type Logger } from "./log";
import type { Clock } from "./reminders";
import type { Store } from "./store";
import type { RunView } from "./task-port";
import { TASK_LABEL } from "./task-port";
import type { PortFor, TaskPort } from "./tasks";
import { THREAD_LABEL } from "./thread-port";

/** A tab in view (or seen this recently) is not closed: someone may be reading it. */
export const FOCUS_HOLD_MS = 2 * 60_000;
/**
 * A message in a run this long after hopkins's own last one is someone else's: Paseo records a
 * message when it reaches the run, which can be a while after hopkins sends it (a run that has to
 * be loaded again first, on a busy host).
 */
export const TYPED_SLACK_MS = 2 * 60_000;
/** After hopkins starts, nothing is closed this long: the apps report what is in view first. */
export const START_HOLD_MS = FOCUS_HOLD_MS;
/** Tabs closed in one pass, at most: a backlog is worked off a few at a time. */
const PER_PASS = 5;

/** In a turn, waiting on its own jobs, or on a permission (as tasks.ts's aliveIn, which this file cannot import). */
function atWork(view: RunView): boolean {
  return view.turnStartedAt !== null || view.background > 0 || view.permissions > 0;
}

/** The latest time hopkins itself sent a message into this run that it knows of: the brief, a pick-up, a nudge, an answer passed on. */
export function ownSentAt(task: Task, run: RunRecord): number {
  const current = task.agentId === run.agentId;
  return Math.max(
    run.sentAt ?? 0,
    run.startedAt,
    ...(run.resumes ?? []).map((r) => r.at),
    current ? (task.answer?.sentAt ?? task.answer?.at ?? 0) : 0,
    current ? (task.live?.sentAt ?? 0) : 0,
  );
}

/**
 * When the user typed into the run, by the times alone: a message well after hopkins's own last
 * one. Only for a run whose messages cannot be read (it is not loaded): a message of theirs right
 * after one of hopkins's, or before a later one of hopkins's, does not show this way.
 */
export function typedAt(task: Task, run: RunRecord, view: Pick<RunView, "lastUserMessageAt"> | null): number | null {
  if (run.typedAt) return run.typedAt;
  const last = view?.lastUserMessageAt ?? null;
  if (last === null || last <= (run.seenUserAt ?? 0)) return null;
  return last > ownSentAt(task, run) + TYPED_SLACK_MS ? last : null;
}

/** What Claude Code injects into a run itself (a reminder, a background job's notice), as blocks between these tags. */
const INJECTED = ["system-reminder", "task-notification"];

/**
 * What is left of a message without what Claude Code injected and without a stop's marker: nobody typed these.
 * The blocks are cut out by hand: a pattern takes minutes on a text of openings that nothing closes.
 */
function typedPart(text: string): string {
  for (const tag of INJECTED) {
    let out = "";
    let at = 0;
    for (;;) {
      const open = text.indexOf(`<${tag}>`, at);
      const close = open === -1 ? -1 : text.indexOf(`</${tag}>`, open);
      if (close === -1) break;
      out += text.slice(at, open);
      at = close + tag.length + 3;
    }
    text = out + text.slice(at);
  }
  return text.replace(/\[Request interrupted[^\]]{0,200}\]/g, "").trim();
}

/**
 * Whether hopkins wrote this message into the run, or nobody did. hopkins's own messages carry a
 * "hopkins-…" id (a pick-up, a nudge, an answer passed on); the brief and a check's prompt are sent
 * without one, and start with their own first line. A "hopkins: …" note counts by its words only
 * when it has no id (read back from a transcript): typed in the app, it has a random one, and it is
 * the user's. What Claude Code injects is set aside first; a message with nothing else is nobody's.
 */
export function hopkinsWrote(message: { id: string | null; text: string }): boolean {
  if (message.id?.startsWith("hopkins-")) return true;
  const words = typedPart(message.text);
  if (!words) return true;
  if (/^(hopkins started this conversation |hopkins asked for this check\. )/.test(words)) return true;
  return !message.id && /^hopkins: /.test(words);
}

/** What a run's messages say since a time: each message, and whether the read reached back that far. */
export interface RunMessages {
  messages: { id: string | null; text: string; at: number | null }[];
  /** The pages reached a row at or before the time asked (or the start): nothing since then was missed. */
  complete: boolean;
}

/**
 * Looks at the messages a run got since hopkins last looked: any it did not write itself makes the
 * run the user's. Its conversation is read only when `readable` (at work now, or seen at work by
 * this hopkins: reading a timeline loads a run that is not loaded, and its process starts), and
 * only back to the last look. A read that could not reach that far, or a run not read, leaves it to
 * the times. "retry": the read failed; ask again later rather than guess.
 */
export async function whoseMessages(task: Task, run: RunRecord, view: RunView | null, port: TaskPort | null, readable: boolean): Promise<Pick<RunRecord, "typedAt" | "seenUserAt"> | "retry" | null> {
  const last = view?.lastUserMessageAt ?? null;
  if (run.typedAt || last === null || last <= (run.seenUserAt ?? 0)) return null;
  // Back to the last look, or to its brief (a run never looked at: every message it got).
  const since = run.seenUserAt ?? run.startedAt - 60_000;
  // An archived run is not read (that would load it): it is closed already.
  if (readable && !view!.archived && port?.userMessages) {
    let read: RunMessages;
    try {
      read = await port.userMessages(run.agentId, since);
    } catch {
      return "retry";
    }
    if (read.complete) {
      const theirs = read.messages.filter((m) => (m.at === null || m.at >= since - 5_000) && !hopkinsWrote(m));
      return theirs.length > 0 ? { typedAt: Math.max(...theirs.map((m) => m.at ?? last)), seenUserAt: last } : { seenUserAt: last };
    }
    // It could not reach back that far: the times judge what it could not see, and the mark moves
    // on (or every look would read the same 25 pages again).
    const typed = typedAt(task, run, view);
    return typed !== null ? { typedAt: typed, seenUserAt: last } : { seenUserAt: last };
  }
  const typed = typedAt(task, run, view);
  return typed !== null ? { typedAt: typed, seenUserAt: last } : null;
}

/**
 * When the task's done report reached the hopkins conversation: its delivery's send (or the note it
 * was merged into during quiet hours). Null while it is still on its way. A task that told nothing
 * (one the user stopped themselves) counts from when it finished.
 */
export function deliveredAt(task: Task, deliveries: readonly Delivery[]): number | null {
  const finished = task.finishedAt ?? task.updatedAt;
  const mine = deliveries.filter((d) => d.task?.id === task.id && d.task.state === "done" && d.createdAt >= finished - 5_000);
  if (mine.length === 0) return finished;
  let at: number | null = null;
  for (const d of mine) {
    const sentAt = d.mergedInto ? deliveries.find((m) => m.id === d.mergedInto)?.sentAt : d.state === "sent" ? d.sentAt : undefined;
    if (sentAt !== undefined) at = Math.max(at ?? 0, sentAt);
    else if (d.state === "failed") at = Math.max(at ?? 0, d.createdAt);
  }
  // Still on its way (quiet hours hold it, deliveries are paused, the conversation cannot be reached):
  // the tab waits for it, however long that takes.
  return at;
}

/** When the task's runs may be closed: the grace after its report reached the user, and after the last time one was in view. */
export function closeDueAt(task: Task, deliveries: readonly Delivery[], focusAt: number | undefined, graceMs: number): number | null {
  const told = deliveredAt(task, deliveries);
  if (told === null) return null;
  return Math.max(told + graceMs, focusAt === undefined ? 0 : focusAt + Math.max(FOCUS_HOLD_MS, graceMs));
}

/** Runs still to decide about: every run of a done task not yet closed or kept. */
export function openRuns(task: Task): RunRecord[] {
  const runs = task.runs ?? [];
  // A task from before runs were recorded has only its agent.
  const all = runs.length > 0 || !task.agentId ? runs : [{ agentId: task.agentId, startedAt: task.startedAt ?? task.createdAt, how: "first" }];
  return all.filter((r) => !r.closed && !r.kept && !r.archivedAt);
}

export type Verdict =
  | { kind: "close"; why: "done" | "superseded" }
  | { kind: "already" }
  | { kind: "keep"; why: "yours" | "not-hopkins" | "gone"; typedAt?: number }
  | { kind: "wait"; why: string };

/** What to do with one run of a done task, from what Paseo says about it now. */
export function verdict(task: Task, run: RunRecord, view: RunView | null, threadAgentId: string | null): Verdict {
  if (view === null) return { kind: "keep", why: "gone" };
  if (run.agentId === threadAgentId || view.labels?.[THREAD_LABEL] !== "task" || view.labels?.[TASK_LABEL] !== task.id) return { kind: "keep", why: "not-hopkins" };
  if (view.archived) return { kind: "already" };
  const typed = run.typedAt ?? typedAt(task, run, view);
  if (typed) return { kind: "keep", why: "yours", typedAt: typed };
  if (atWork(view)) return { kind: "wait", why: view.permissions > 0 ? "a permission waits" : "it is at work" };
  return { kind: "close", why: run.agentId === task.agentId ? "done" : "superseded" };
}

/** Reads of a run's messages that may fail in a row (a minute apart) before the times decide instead. */
const MAX_FAILED_READS = 5;

/** A run that is at work (or waits on a permission) after its task is done is looked at again this often, not every tick. */
const LOOK_AGAIN_MS = 60_000;

export class TabCloser {
  /** The last time an app reported one of a task's runs in view, by task. */
  private readonly focus = new Map<string, number>();
  private readonly lastLook = new Map<string, number>();
  /** Reads of a run's messages that failed in a row: after a few, the times decide rather than waiting forever. */
  private readonly failedReads = new Map<string, number>();
  private readonly startedAt: number;
  private passing: Promise<void> | null = null;

  constructor(
    private readonly store: Store,
    /** The way to a task's computer, or null while it cannot be reached: its tabs are closed when it is back. */
    private readonly port: PortFor,
    private readonly clock: Clock,
    private readonly config: () => Config,
    private readonly log: Logger,
    /** Whether this hopkins saw the run at work (so it is loaded, and reading its messages starts nothing). */
    private readonly wasAtWork: (agentId: string) => boolean = () => false,
  ) {
    this.startedAt = clock.now();
  }

  /** An app has this task's run in view (its composer is focused). */
  noteFocus(taskId: string, now = this.clock.now()): void {
    if (!this.store.getTask(taskId)) return;
    // Told when it comes into view, not on every report (every 30 seconds while it stays).
    if (now - (this.focus.get(taskId) ?? 0) > FOCUS_HOLD_MS) this.log.info("a run is in view: its tab is not closed while it is", { task: taskId });
    this.focus.set(taskId, now);
  }

  focusAt(taskId: string): number | undefined {
    return this.focus.get(taskId);
  }

  /** Closes what is due. One pass at a time; a pass started while one runs waits for it. */
  tick(now: number): Promise<void> {
    if (this.passing) return this.passing;
    this.passing = this.pass(now).finally(() => {
      this.passing = null;
    });
    return this.passing;
  }

  private async pass(now: number): Promise<void> {
    const graceMs = this.config().closeDoneRunsAfterMs;
    // Closing is off: when it is turned on again it starts from then, not with a wave of the tabs
    // of everything done meanwhile (and runs done before this release are the one-time tidy's).
    if (graceMs === null) {
      this.store.clearCloseRunsSince();
      return;
    }
    const since = this.store.closeRunsSince(now);
    if (now - this.startedAt < START_HOLD_MS) return;
    const deliveries = this.store.deliveries();
    /** Computers that did not answer in this pass: the next one asks them again. */
    const failing = new Set<string>();
    let closed = 0;
    for (const task of this.store.tasks()) {
      if (closed >= PER_PASS) break;
      if (task.state !== "done" || task.kind === "check" || task.keepOpen) continue;
      // Runs done before this release are left to the one-time tidy: nobody is surprised by a wave of closing tabs.
      if ((task.finishedAt ?? task.updatedAt) < since) continue;
      const runs = openRuns(task);
      if (runs.length === 0) continue;
      const due = closeDueAt(task, deliveries, this.focus.get(task.id), graceMs);
      if (due === null || now < due) continue;
      const port = this.port(task);
      if (!port?.peek || !port.archive) continue;
      for (const run of runs) {
        if (closed >= PER_PASS || failing.has(computerKey(task))) break;
        if (now - (this.lastLook.get(run.agentId) ?? 0) < LOOK_AGAIN_MS) continue;
        this.lastLook.set(run.agentId, now);
        const result = await this.decide(task.id, run.agentId, port);
        if (result === "closed") closed += 1;
        if (result === "error") failing.add(computerKey(task));
      }
    }
  }

  /** Looks at one run, and closes or keeps it. Every outcome but "wait" is recorded, so a reload never decides it twice. */
  private async decide(taskId: string, agentId: string, port: TaskPort): Promise<"closed" | "kept" | "wait" | "error"> {
    let view: RunView | null;
    try {
      view = await port.peek!(agentId);
    } catch (err) {
      this.log.warn("could not look at a finished run", { task: taskId, agent: agentId.slice(0, 8), error: errorText(err) });
      return "error";
    }
    // Whose its latest messages are: any of the user's makes it theirs. Read only from a run this
    // hopkins saw at work (it is loaded) or one at work now; a read that failed is tried again later.
    const before = this.store.getTask(taskId);
    const known = before?.runs?.find((r) => r.agentId === agentId);
    if (before && known && view) {
      const readable = (this.failedReads.get(agentId) ?? 0) < MAX_FAILED_READS && (this.wasAtWork(agentId) || atWork(view));
      const found = await whoseMessages(before, known, view, port, readable);
      if (found === "retry") {
        this.failedReads.set(agentId, (this.failedReads.get(agentId) ?? 0) + 1);
        return "wait";
      }
      this.failedReads.delete(agentId);
      if (found) this.record(before, agentId, found);
    }
    // Looked at again after the waits: the task may have changed meanwhile (run again, kept open).
    const task = this.store.getTask(taskId);
    const run = task?.runs?.find((r) => r.agentId === agentId) ?? (task?.agentId === agentId ? { agentId, startedAt: task.startedAt ?? task.createdAt, how: "first" } : undefined);
    if (!task || !run || task.state !== "done" || task.keepOpen || this.config().closeDoneRunsAfterMs === null) return "wait";
    const v = verdict(task, run, view, this.store.threadAgentId());
    const now = this.clock.now();
    if (v.kind === "wait") return "wait";
    // Came into view while this pass waited on Paseo: not closed under them.
    const seen = this.focus.get(taskId);
    if (v.kind === "close" && seen !== undefined && now - seen < FOCUS_HOLD_MS) return "wait";
    if (v.kind === "close") {
      // One last look, just before: a message that arrived meanwhile (from an app, the CLI, another
      // agent) or a turn it started is not cut short; nor is a child agent of its still at work
      // (Paseo archives a run's children with it).
      const now2 = await port.peek!(agentId).catch(() => undefined);
      if (!now2 || now2.archived || atWork(now2) || now2.lastUserMessageAt !== (view?.lastUserMessageAt ?? null)) return "wait";
      if (port.childrenAtWork && (await port.childrenAtWork(agentId).catch(() => 1)) > 0) return "wait";
    }
    if (v.kind === "keep") {
      this.record(task, agentId, { kept: v.why, ...(v.typedAt ? { typedAt: v.typedAt } : {}) });
      this.log.info("kept a finished run's tab open", { task: task.id, agent: agentId.slice(0, 8), why: v.why });
      this.store.logClose({ at: new Date(now).toISOString(), action: "kept", task: task.id, run: agentId, title: runTitle(task.text), why: v.why });
      return "kept";
    }
    if (v.kind === "already") {
      this.record(task, agentId, { closed: "already", archivedAt: view?.archived ? now : undefined });
      return "kept";
    }
    try {
      await port.archive!(agentId);
    } catch (err) {
      this.log.warn("could not close a finished run's tab", { task: task.id, agent: agentId.slice(0, 8), error: errorText(err) });
      return "error";
    }
    const at = this.clock.now();
    this.record(task, agentId, { closed: v.why, archivedAt: at });
    this.store.event("run-closed", { id: task.id, agent: agentId, why: v.why });
    this.log.info("closed a finished run's tab", { task: task.id, agent: agentId.slice(0, 8), why: v.why });
    this.store.logClose({ at: new Date(at).toISOString(), action: "closed", task: task.id, run: agentId, title: runTitle(task.text), why: v.why === "done" ? "its work is done and its report reached you" : "an earlier try of a task that is now done", finishedAt: task.finishedAt ? new Date(task.finishedAt).toISOString() : undefined });
    return "closed";
  }

  private record(task: Task, agentId: string, patch: Partial<RunRecord>): void {
    const current = this.store.getTask(task.id);
    if (!current) return;
    const runs = current.runs && current.runs.some((r) => r.agentId === agentId) ? current.runs : [...(current.runs ?? []), { agentId, startedAt: current.startedAt ?? current.createdAt, how: "first" }];
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<RunRecord>;
    this.store.putTask({ ...current, runs: runs.map((r) => (r.agentId === agentId ? { ...r, ...clean } : r)) });
    this.store.save();
  }
}
