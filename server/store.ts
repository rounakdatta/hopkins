// Durable state: one JSON snapshot written atomically (temp file, fsync,
// rename) with the previous good copy kept as a backup, plus an append-only
// event journal that records ids and transitions, never reminder text.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ArchivedTaskSchema, BackfillStateSchema, DeliverySchema, idleBackfill, ReminderSchema, SeriesSchema, SuggestionSchema, TaskSchema, type ArchivedTask, type BackfillState, type Computer, type Delivery, type Reminder, type Series, type Source, type Suggestion, type Task } from "../shared/model";
import { BillSchema } from "./bill-feed";
import { errorText, type Logger } from "./log";

const RecapStateSchema = z.object({
  morning: z.string().nullable().default(null),
  evening: z.string().nullable().default(null),
  /** Local date each recap was last sent for. */
  sent: z.object({ morning: z.string().optional(), evening: z.string().optional() }).default({}),
});
export type RecapState = z.infer<typeof RecapStateSchema>;

/** A prerequisite found missing (GPG locked, say): since when, and when the user was told, so one outage is told once. */
const OutageSchema = z.object({ since: z.number(), toldAt: z.number().optional() });
export type Outage = z.infer<typeof OutageSchema>;

/** A bill that has, or had, a reminder (see bills.ts). */
const BillRecordSchema = z.looseObject({
  /** As the feed last had it. */
  bill: BillSchema,
  /** The feed has closed it (paid, settled, carried): should it be owed again, it comes back. */
  closed: z.boolean().optional(),
  /** Why it came back after it was done. */
  back: z.string().optional(),
  /** It came back because no payment followed their done. The next done is final. */
  doubted: z.boolean().optional(),
});
export type BillRecord = z.infer<typeof BillRecordSchema>;

const BillsStateSchema = z.looseObject({
  /** By its reminder's id. */
  records: z.record(z.string(), BillRecordSchema),
  /** The feed cannot be read, or is old: since when, why, and whether the user was told. */
  trouble: z.object({ since: z.number(), why: z.string(), told: z.boolean().optional() }).optional(),
});
export type BillsState = z.infer<typeof BillsStateSchema>;

// Unknown keys are kept (a later release's), so a load and save here never loses them.
const StateSchema = z.looseObject({
  version: z.literal(1),
  reminders: z.array(ReminderSchema),
  deliveries: z.array(DeliverySchema),
  thread: z.object({ agentId: z.string().nullable() }),
  recaps: RecapStateSchema.prefault({}),
  suggestions: z.array(SuggestionSchema).default([]),
  /** Per-conversation read position for live noticing: the timeline sequence already read. */
  cursors: z.record(z.string(), z.object({ epoch: z.string(), seq: z.number() })).default({}),
  backfill: BackfillStateSchema.default(idleBackfill()),
  tasks: z.array(TaskSchema).default([]),
  /**
   * Finished tasks past the last 100, as the Week and Month views show them, for 62 days. A new key:
   * an older hopkins drops it and loads the rest of the file.
   */
  archive: z.array(ArchivedTaskSchema).default([]),
  /** Prerequisites found missing and not yet seen fixed (0.5). */
  outages: z.record(z.string(), OutageSchema).default({}).catch({}),
  /**
   * The supervisor's own marks (0.5): when the last digest went out; since when finished runs'
   * tabs are closed (0.5.1: runs done before it are left to the one-time tidy, never closed by surprise).
   */
  supervisor: z.looseObject({ digestAt: z.number().optional(), closeRunsSince: z.number().optional() }).default({}).catch({}),
  /**
   * Recurring tasks (0.5.2). A new key: an older hopkins keeps it as it is (unknown keys are kept)
   * and simply starts no runs for it. Read one by one, like tasks (see splitSeries).
   */
  series: z.array(SeriesSchema).default([]),
  /** Bills (0.6). A new key: an older hopkins keeps it as it is, and their reminders as ordinary ones. */
  bills: BillsStateSchema.default({ records: {} }).catch({ records: {} }),
});
export type State = z.infer<typeof StateSchema>;

const emptyState = (): State => ({ version: 1, reminders: [], deliveries: [], thread: { agentId: null }, recaps: { morning: null, evening: null, sent: {} }, suggestions: [], cursors: {}, backfill: idleBackfill(), tasks: [], archive: [], outages: {}, supervisor: {}, series: [], bills: { records: {} } });

/**
 * Reads the file's tasks one by one: a task this release cannot read (a later release's, or a
 * damaged one) is kept aside, exactly as it was, and written back with the rest; it never fails
 * the file or gets lost.
 */
function splitTasks(raw: unknown): { raw: unknown; aside: unknown[] } {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { tasks?: unknown }).tasks)) return { raw, aside: [] };
  const all = (raw as { tasks: unknown[] }).tasks;
  const keep: unknown[] = [];
  const aside: unknown[] = [];
  for (const t of all) (TaskSchema.safeParse(t).success ? keep : aside).push(t);
  const earlier = (raw as { tasksAside?: unknown }).tasksAside;
  return { raw: { ...(raw as object), tasks: keep }, aside: [...(Array.isArray(earlier) ? earlier : []), ...aside] };
}

/** A backstop still untouched: scheduled, never started. Once an older hopkins started it, it is an ordinary task. */
function dormantTask(t: Task): boolean {
  return t.dormant !== undefined && t.state === "scheduled" && (t.attempts ?? 0) === 0 && !t.agentId;
}

/** The same for recurring tasks: one this release cannot read is kept aside as it was, never lost. */
function splitSeries(raw: unknown): { raw: unknown; aside: unknown[] } {
  if (!raw || typeof raw !== "object") return { raw, aside: [] };
  if (!Array.isArray((raw as { series?: unknown }).series)) raw = { ...(raw as object), series: [] };
  const keep: unknown[] = [];
  const aside: unknown[] = [];
  // Those set aside before are read again too: one a later release wrote may read now.
  const earlier = (raw as { seriesAside?: unknown }).seriesAside;
  const all = [...(raw as { series: unknown[] }).series, ...(Array.isArray(earlier) ? earlier : [])];
  for (const x of all) (SeriesSchema.safeParse(x).success ? keep : aside).push(x);
  return { raw: { ...(raw as object), series: keep }, aside };
}

/**
 * What runs on other computers (0.7), under a key of its own rather than among the tasks: a hopkins
 * before 0.7 does not know that a task can belong elsewhere and would run it here. It keeps an
 * unknown key as it is, so there it is neither run nor lost.
 */
interface Elsewhere {
  tasks: unknown[];
  series: unknown[];
  archive: unknown[];
}

/**
 * Takes the other computers' records out of the file, one by one. One that cannot be read (a later
 * release's, or its computer damaged) stays here as it was, never among the tasks of this computer.
 */
function splitElsewhere(raw: unknown): { raw: unknown; read: { tasks: Task[]; series: Series[]; archive: ArchivedTask[] }; aside: Elsewhere } {
  const read = { tasks: [] as Task[], series: [] as Series[], archive: [] as ArchivedTask[] };
  const aside: Elsewhere = { tasks: [], series: [], archive: [] };
  if (!raw || typeof raw !== "object" || !("elsewhere" in raw)) return { raw, read, aside };
  const { elsewhere, ...rest } = raw as { elsewhere?: Partial<Record<keyof Elsewhere, unknown>> };
  const sort = <T extends { computer?: unknown }>(from: unknown, schema: { safeParse(x: unknown): { success: true; data: T } | { success: false } }, keep: T[], other: unknown[]) => {
    for (const x of Array.isArray(from) ? from : []) {
      const r = schema.safeParse(x);
      if (r.success && r.data.computer) keep.push(r.data);
      else other.push(x);
    }
  };
  sort(elsewhere?.tasks, TaskSchema, read.tasks, aside.tasks);
  sort(elsewhere?.series, SeriesSchema, read.series, aside.series);
  sort(elsewhere?.archive, ArchivedTaskSchema, read.archive, aside.archive);
  return { raw: rest, read, aside };
}

const here = (x: { computer?: unknown }) => !x.computer;
const there = (x: { computer?: unknown }) => Boolean(x.computer);

export const STATE_FILE = "state.json";
const BACKUP_FILE = "state.json.bak";
const JOURNAL_FILE = "events.jsonl";
const JOURNAL_MAX_BYTES = 5 * 1024 * 1024;
const KEEP_DELIVERIES = 300;
const KEEP_CLOSED_TASKS = 100;
const KEEP_ENDED_SERIES = 50;
/** Closed reminders kept of those that the chats on one other computer set. Those set here are all kept: nobody sets that many. */
const KEEP_CLOSED_FROM = 500;
/** How long finished tasks stay in the archive: this month and the last, whole. */
export const ARCHIVE_DAYS = 62;
const ARCHIVE_MAX = 5000;
/** A change only of how a run is doing (its last sign of life) waits this long to be written, with whatever comes next. */
const LAZY_SAVE_MS = 30_000;
/**
 * Kept whole in the state file this long after it finished (or was sent): a finished task's brief,
 * a sent message's text. Then they move to archive/briefs-YYYY-MM.jsonl and archive/messages-YYYY-MM.jsonl.
 */
const COMPACT_AFTER_DAYS = 3;
/** How often the state is looked over for what to move. */
const COMPACT_EVERY_MS = 3_600_000;

export function defaultDataDir(): string {
  const home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  return path.join(home, "plugin-data", "hopkins");
}

export class Store {
  private state: State = emptyState();
  /** Tasks this release could not read, kept as they were (see splitTasks). */
  private aside: unknown[] = [];
  /** Recurring tasks this release could not read, kept as they were (see splitSeries). */
  private seriesAside: unknown[] = [];
  /** Other computers' records this release could not read, kept as they were (see splitElsewhere). */
  private elsewhereAside: Elsewhere = { tasks: [], series: [], archive: [] };
  /**
   * Each recurring task's backstop, by series id: a one-off kept out of the task list here (nothing
   * in this release sees it, so nothing shows or starts it) and written into the file's tasks, where
   * an older hopkins finds it as an ordinary scheduled task.
   */
  private dormant = new Map<string, Task>();
  private readonly file: string;
  private readonly backup: string;
  private readonly journal: string;
  private readonly listeners = new Set<() => void>();
  /** Bumped by every save of a real change (not a lazy one): what the views use to know the days changed. */
  private rev = 0;
  /** Bumped whenever a suggestion changes; with the start time, the app's key for its copy of the noticed list. */
  private noticedRev = 0;
  private readonly started = Date.now().toString(36);
  private lazy: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private compactedAt = 0;

  constructor(
    readonly dir: string,
    private readonly log: Logger,
  ) {
    this.file = path.join(dir, STATE_FILE);
    this.backup = path.join(dir, BACKUP_FILE);
    this.journal = path.join(dir, JOURNAL_FILE);
  }

  /** Loads state, falling back to the backup. A corrupt file is moved aside, never overwritten. */
  load(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.dir, 0o700);
    } catch {
      // Best effort: the parent may be shared, but our own directory should be private.
    }
    for (const candidate of [this.file, this.backup]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const { raw: whole, read: others, aside: othersAside } = splitElsewhere(JSON.parse(fs.readFileSync(candidate, "utf8")));
        const { raw: withTasks, aside } = splitTasks(whole);
        const { raw, aside: seriesAside } = splitSeries(withTasks);
        this.state = StateSchema.parse(raw);
        this.state.tasks.push(...others.tasks);
        this.state.series.push(...others.series);
        this.state.archive.push(...others.archive);
        this.elsewhereAside = othersAside;
        delete (this.state as { tasksAside?: unknown }).tasksAside;
        delete (this.state as { seriesAside?: unknown }).seriesAside;
        this.aside = aside;
        this.seriesAside = seriesAside;
        // A backstop an older hopkins already started (or changed) is an ordinary task now; one still
        // untouched goes back to being a backstop.
        this.dormant = new Map();
        this.state.tasks = this.state.tasks.filter((t) => {
          if (!dormantTask(t)) return true;
          this.dormant.set(t.dormant!.series, t);
          return false;
        });
        if (aside.length) this.log.warn("some tasks could not be read; they are kept as they are", { count: aside.length });
        if (seriesAside.length) this.log.warn("some recurring tasks could not be read; they are kept as they are", { count: seriesAside.length });
        const lost = othersAside.tasks.length + othersAside.series.length + othersAside.archive.length;
        if (lost) this.log.warn("some tasks of other computers could not be read; they are kept as they are, and do not run", { count: lost });
        if (candidate === this.backup) this.log.warn("state restored from backup");
        // What moved to the archive is written at once, so the next start does not move it again. A
        // failed write here must not read as a damaged file (that would move it aside): it waits.
        if (this.migrate()) {
          try {
            this.write();
          } catch (err) {
            this.log.warn("could not write the compacted state yet; the next save writes it", { error: errorText(err) });
          }
        }
        return;
      } catch (err) {
        const aside = `${candidate}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(candidate, aside);
        } catch {
          // If we cannot move it, we still refuse to overwrite it below by keeping the backup path.
        }
        this.log.error("state file unreadable, moved aside", { file: path.basename(candidate), error: errorText(err) });
      }
    }
    this.state = emptyState();
  }

  /**
   * Called after every save. Every change is saved, so this is the one place no change can slip
   * past: whatever shows the state (the Today screen, the badge, the cards) refreshes from here.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Fills in what a release before 0.5 did not keep: each task's run history, from the run it
   * knew. Idempotent, additive only.
   */
  private migrate(): boolean {
    const compacted = this.compact(Date.now());
    for (const t of this.state.tasks) {
      if (!t.runs && t.agentId) {
        t.runs = [{ agentId: t.agentId, startedAt: t.startedAt ?? t.dueAt, how: (t.tries?.length ?? 0) > 0 ? "retry" : "first" }];
        // A run an older release left at work has been at work since it started: its stretch is open.
        if (t.state === "running" && t.kind !== "check" && t.stretchAt === undefined) t.stretchAt = t.startedAt ?? t.dueAt;
      }
    }
    return compacted;
  }

  /**
   * Writes the whole state now: temp file, fsync, rename. The previous file stays as the backup by a
   * hard link (no copy: half the bytes written); where links are not possible, it is copied.
   */
  save(): void {
    this.rev += 1;
    this.write();
    this.notify();
  }

  /**
   * A change only to how a run is doing: the views see it now, the disk with the next save, at most
   * LAZY_SAVE_MS later. Losing it in a crash loses nothing that matters: a run's signs are read again.
   */
  saveSoon(): void {
    if (!this.lazy) {
      this.lazy = setTimeout(() => {
        this.lazy = null;
        try {
          this.write();
        } catch (err) {
          // Nothing is lost: memory holds it, and the next save writes everything.
          this.log.warn("could not write the state yet; the next save writes it", { error: errorText(err) });
        }
      }, LAZY_SAVE_MS);
      (this.lazy as { unref?: () => void }).unref?.();
    }
    this.notify();
  }

  /** Writes what a lazy save still holds (on stop). */
  flush(): void {
    if (this.lazy) this.write();
  }

  /**
   * The hopkins it belongs to has stopped. Something of it may still be under way (a look into history, a
   * send): what that changes is not written any more, or it could undo what a later hopkins has saved.
   */
  close(): void {
    this.flush();
    this.closed = true;
  }

  /** Changes since load: views carry it, so a change that shows nowhere on Today still refreshes Day, Week and Month. */
  revision(): number {
    return this.rev;
  }

  private write(): void {
    if (this.lazy) {
      clearTimeout(this.lazy);
      this.lazy = null;
    }
    if (this.closed) return;
    const { tasks, series, archive, ...rest } = this.state;
    // The keys of this computer hold only its own work; the rest goes under a key an older hopkins leaves alone.
    const elsewhere: Elsewhere = {
      tasks: [...tasks.filter(there), ...this.elsewhereAside.tasks],
      series: [...series.filter(there), ...this.elsewhereAside.series],
      archive: [...archive.filter(there), ...this.elsewhereAside.archive],
    };
    const json = `${JSON.stringify({
      ...rest,
      tasks: [...tasks.filter(here), ...this.dormant.values()],
      series: series.filter(here),
      archive: archive.filter(here),
      ...(this.aside.length ? { tasksAside: this.aside } : {}),
      ...(this.seriesAside.length ? { seriesAside: this.seriesAside } : {}),
      ...(elsewhere.tasks.length + elsewhere.series.length + elsewhere.archive.length ? { elsewhere } : {}),
    })}\n`;
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(this.file)) keepAsBackup(this.file, this.backup);
    fs.renameSync(tmp, this.file);
    try {
      const dfd = fs.openSync(this.dir, "r");
      fs.fsyncSync(dfd);
      fs.closeSync(dfd);
    } catch {
      // Directory fsync is not supported everywhere; the rename is still atomic.
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        this.log.warn("a change listener failed", { error: errorText(err) });
      }
    }
  }

  /** Appends a transition to the journal. Callers pass ids and states only. */
  event(type: string, data: Record<string, string | number | boolean | null | undefined> = {}): void {
    try {
      const line = `${JSON.stringify({ at: Date.now(), type, ...data })}\n`;
      if (fs.existsSync(this.journal) && fs.statSync(this.journal).size > JOURNAL_MAX_BYTES) {
        fs.renameSync(this.journal, `${this.journal}.1`);
      }
      fs.appendFileSync(this.journal, line, { mode: 0o600 });
    } catch (err) {
      this.log.warn("journal write failed", { error: errorText(err) });
    }
  }

  // --- reminders -----------------------------------------------------------

  reminders(): readonly Reminder[] {
    return this.state.reminders;
  }

  get(id: string): Reminder | undefined {
    return this.state.reminders.find((r) => r.id === id);
  }

  put(reminder: Reminder): void {
    const i = this.state.reminders.findIndex((r) => r.id === reminder.id);
    if (i === -1) this.state.reminders.push(reminder);
    else this.state.reminders[i] = reminder;
    // A computer gone wrong could have reminders set and closed all day: its oldest closed ones go to the archive.
    const from = reminder.source.computer?.id;
    if (from === undefined || !over(reminder)) return;
    const closed = this.state.reminders.filter((r) => r.source.computer?.id === from && over(r));
    if (closed.length <= KEEP_CLOSED_FROM) return;
    const old = closed.sort((a, b) => (a.closedAt ?? a.createdAt) - (b.closedAt ?? b.createdAt)).slice(0, closed.length - KEEP_CLOSED_FROM);
    const at = Date.now();
    if (!this.appendArchive(`reminders-${new Date(at).toISOString().slice(0, 7)}.jsonl`, old.map((r) => `${JSON.stringify({ archivedAt: at, reminder: r })}\n`).join(""))) return;
    const drop = new Set(old.map((r) => r.id));
    this.state.reminders = this.state.reminders.filter((r) => !drop.has(r.id));
  }

  /** Hard delete, used only for "forget". */
  remove(id: string): boolean {
    const before = this.state.reminders.length;
    this.state.reminders = this.state.reminders.filter((r) => r.id !== id);
    for (const d of this.state.deliveries) {
      if (d.reminderIds.includes(id)) {
        d.reminderIds = d.reminderIds.filter((x) => x !== id);
        delete d.message;
      }
    }
    return this.state.reminders.length !== before;
  }

  // --- deliveries ------------------------------------------------------------

  deliveries(): readonly Delivery[] {
    return this.state.deliveries;
  }

  getDelivery(id: string): Delivery | undefined {
    return this.state.deliveries.find((d) => d.id === id);
  }

  putDelivery(delivery: Delivery): void {
    const i = this.state.deliveries.findIndex((d) => d.id === delivery.id);
    if (i === -1) this.state.deliveries.push(delivery);
    else this.state.deliveries[i] = delivery;
    if (i === -1) this.compactSometimes();
    if (this.state.deliveries.length > KEEP_DELIVERIES) {
      const open = (d: Delivery) => d.state === "pending" || d.state === "sending";
      const closed = this.state.deliveries.filter((d) => !open(d));
      const dropping = closed.slice(0, this.state.deliveries.length - KEEP_DELIVERIES);
      // The record goes; its text, if it still has one, goes to the archive first (or the record stays).
      const texts = dropping.filter((d) => d.message !== undefined);
      if (texts.length && !this.appendArchive(`messages-${new Date().toISOString().slice(0, 7)}.jsonl`, texts.map((d) => `${JSON.stringify({ at: Date.now(), id: d.id, kind: d.kind, sentAt: d.sentAt ?? null, message: d.message })}\n`).join(""))) return;
      const drop = new Set(dropping.map((d) => d.id));
      this.state.deliveries = this.state.deliveries.filter((d) => !drop.has(d.id));
    }
  }

  removeDelivery(id: string): void {
    this.state.deliveries = this.state.deliveries.filter((d) => d.id !== id);
  }

  // --- thread ----------------------------------------------------------------

  threadAgentId(): string | null {
    return this.state.thread.agentId;
  }

  setThreadAgentId(id: string | null): void {
    this.state.thread.agentId = id;
  }

  // --- recaps ----------------------------------------------------------------

  recaps(): RecapState {
    return this.state.recaps;
  }

  setRecaps(recaps: RecapState): void {
    this.state.recaps = recaps;
  }

  // --- suggestions, cursors, backfill ------------------------------------------------

  suggestions(): readonly Suggestion[] {
    return this.state.suggestions;
  }

  /** Changes whenever the noticed list may have: the app refetches its copy when this moves. */
  noticedKey(): string {
    return `${this.started}.${this.noticedRev}`;
  }

  putSuggestion(suggestion: Suggestion): void {
    this.noticedRev += 1;
    const i = this.state.suggestions.findIndex((x) => x.id === suggestion.id);
    if (i === -1) this.state.suggestions.push(suggestion);
    else this.state.suggestions[i] = suggestion;
    // Keep every key (so dismissed things stay dismissed) but drop old closed bodies.
    if (this.state.suggestions.length > 2000) {
      this.state.suggestions = this.state.suggestions.filter((x) => x.state === "open").concat(this.state.suggestions.filter((x) => x.state !== "open").slice(-1500));
    }
  }

  cursor(agentId: string): { epoch: string; seq: number } | undefined {
    return this.state.cursors[agentId];
  }

  setCursor(agentId: string, cursor: { epoch: string; seq: number }): void {
    this.state.cursors[agentId] = cursor;
  }

  // --- bills -----------------------------------------------------------------

  bills(): Readonly<BillsState> {
    return this.state.bills;
  }

  /** Saved with the next save. */
  setBills(bills: BillsState): void {
    this.state.bills = bills;
  }

  /** The bill a reminder is about, if it is about one. */
  billOf(reminderId: string): BillRecord | undefined {
    return this.state.bills.records[reminderId];
  }

  // --- tasks -----------------------------------------------------------------

  tasks(): readonly Task[] {
    return this.state.tasks;
  }

  getTask(id: string): Task | undefined {
    return this.state.tasks.find((t) => t.id === id);
  }

  putTask(task: Task): void {
    const i = this.state.tasks.findIndex((t) => t.id === task.id);
    if (i === -1) this.state.tasks.push(task);
    else this.state.tasks[i] = task;
    this.compactSometimes();
    // Keep every open task and the last 100 closed ones whole; older ones go to the archive, which
    // keeps what the Week and Month views show of them. Each computer has room of its own: whatever is
    // set and cancelled on one, what was done on another stays. So does a task whose outcome still waits
    // to be told (quiet hours, say): the message is written from it.
    const sameComputer = (x: { computer?: Computer | undefined }) => x.computer?.id === task.computer?.id;
    const closed = this.state.tasks.filter((t) => sameComputer(t) && (t.state === "done" || t.state === "failed" || t.state === "cancelled"));
    if (closed.length > KEEP_CLOSED_TASKS) {
      const untold = new Set(this.state.deliveries.flatMap((d) => (d.task && (d.state === "pending" || d.state === "sending") ? [d.task.id] : [])));
      const old = closed
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, closed.length - KEEP_CLOSED_TASKS)
        .filter((t) => !untold.has(t.id));
      if (old.length === 0) return;
      const drop = new Set(old.map((t) => t.id));
      // The whole record goes to this month's archive file first: finished work is archived, never
      // deleted. If that file cannot be written, the tasks stay here whole (the state file grows a
      // little until it can) rather than being dropped.
      if (!this.keepForGood(old)) return;
      this.state.tasks = this.state.tasks.filter((t) => !drop.has(t.id));
      const archived = this.state.archive.filter((a) => !drop.has(a.id));
      for (const t of old) {
        if (t.kind === "check") continue;
        archived.push({
          id: t.id,
          text: t.text,
          state: t.state as ArchivedTask["state"],
          scope: t.scope,
          dueAt: t.dueAt,
          finishedAt: t.finishedAt ?? t.updatedAt,
          ...(t.report ?? t.error ? { report: (t.report ?? t.error)!.slice(0, 400) } : {}),
          agentId: t.agentId,
          ...(t.tries?.length ? { tries: t.tries.length } : {}),
          ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
          ...(t.series ? { series: { id: t.series.id, at: t.series.at } } : {}),
          ...(t.computer ? { computer: t.computer } : {}),
        });
      }
      const cutoff = task.updatedAt - ARCHIVE_DAYS * 86_400_000;
      const kept = archived.filter((a) => a.finishedAt >= cutoff);
      const surplus = new Set(kept.filter(sameComputer).slice(0, -ARCHIVE_MAX));
      this.state.archive = kept.filter((a) => !surplus.has(a));
    }
  }

  /**
   * What the state file no longer needs whole moves to the archive (append-only, private), nothing
   * deleted: the brief of a task done or cancelled more than COMPACT_AFTER_DAYS ago (such a task never
   * runs again: only scheduled, missed and failed ones can; an older hopkins never reads a finished
   * task's brief either, so it reads these tasks as before), and the text of messages sent that long
   * ago. What cannot be archived stays where it is. Returns whether anything moved.
   */
  private compact(now: number): boolean {
    this.compactedAt = now;
    const cutoff = now - COMPACT_AFTER_DAYS * 86_400_000;
    const old = this.state.tasks.filter((t) => finished(t) && t.instructions && (t.finishedAt ?? t.updatedAt) < cutoff && !t.instructions.includes(BACKSTOP_MARK));
    const moved = old.length > 0 && this.archiveBriefs(old, now);
    if (moved) for (const t of old) t.instructions = "";
    return this.compactMessages(cutoff, now) || moved;
  }

  /** Looks the state over at most once an hour (a scan of a few hundred records). */
  private compactSometimes(): void {
    const now = Date.now();
    if (now - this.compactedAt >= COMPACT_EVERY_MS) this.compact(now);
  }

  private archiveBriefs(tasks: readonly Task[], at: number): boolean {
    const lines = tasks.map((t) => `${JSON.stringify({ at, id: t.id, text: t.text, instructions: t.instructions })}\n`).join("");
    return this.appendArchive(`briefs-${new Date(at).toISOString().slice(0, 7)}.jsonl`, lines);
  }

  /** The text of messages sent before `cutoff` moves to archive/messages-YYYY-MM.jsonl; the record stays. */
  private compactMessages(cutoff: number, now: number): boolean {
    const old = this.state.deliveries.filter((d) => d.state === "sent" && d.message !== undefined && (d.sentAt ?? d.createdAt) < cutoff);
    if (old.length === 0) return false;
    const lines = old.map((d) => `${JSON.stringify({ at: now, id: d.id, kind: d.kind, sentAt: d.sentAt ?? null, message: d.message })}\n`).join("");
    if (!this.appendArchive(`messages-${new Date(now).toISOString().slice(0, 7)}.jsonl`, lines)) return false;
    for (const d of old) delete d.message;
    return true;
  }

  /**
   * Appends to an archive file and syncs it to disk before the state that no longer holds the text is
   * written: a power cut can never keep the state and lose the archive.
   */
  private appendArchive(name: string, lines: string): boolean {
    try {
      const dir = path.join(this.dir, "archive");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, name);
      const fresh = !fs.existsSync(file);
      const fd = fs.openSync(file, "a", 0o600);
      try {
        // writeFileSync on a descriptor keeps writing until every byte is down (a single write may not).
        fs.writeFileSync(fd, lines);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fresh) syncFolder(dir);
      return true;
    } catch (err) {
      this.log.warn("could not write to the archive; the text stays in the state file", { file: name, error: errorText(err) });
      return false;
    }
  }

  /** Appends whole task records to archive/tasks-YYYY-MM.jsonl (append-only, private). */
  private keepForGood(tasks: readonly Task[]): boolean {
    if (tasks.length === 0) return true;
    const lines = tasks.map((t) => `${JSON.stringify({ archivedAt: Date.now(), task: t })}\n`).join("");
    return this.appendArchive(`tasks-${new Date().toISOString().slice(0, 7)}.jsonl`, lines);
  }


  /** Finished tasks past the last 100 (see putTask). */
  archive(): readonly ArchivedTask[] {
    return this.state.archive;
  }

  // --- supervision ----------------------------------------------------------------------

  outages(): Readonly<Record<string, Outage>> {
    return this.state.outages;
  }

  setOutage(name: string, outage: Outage): void {
    this.state.outages[name] = outage;
  }

  clearOutage(name: string): void {
    if (!(name in this.state.outages)) return;
    delete this.state.outages[name];
    this.save();
  }

  digestAt(): number | undefined {
    return this.state.supervisor.digestAt;
  }

  setDigestAt(at: number): void {
    this.state.supervisor = { ...this.state.supervisor, digestAt: at };
  }

  /** Since when done runs' tabs are closed: set the first time it is asked while closing is on (a reload keeps it). */
  closeRunsSince(now: number): number {
    const since = this.state.supervisor.closeRunsSince;
    if (since !== undefined) return since;
    this.state.supervisor = { ...this.state.supervisor, closeRunsSince: now };
    this.save();
    return now;
  }

  /** Closing was turned off: turned on again, it starts from then. */
  clearCloseRunsSince(): void {
    if (this.state.supervisor.closeRunsSince === undefined) return;
    const { closeRunsSince: _, ...rest } = this.state.supervisor;
    this.state.supervisor = rest;
    this.save();
  }

  /** Appends one line to closed-runs.jsonl (private): every tab hopkins closed or chose to keep, and why. */
  logClose(entry: Record<string, unknown>): void {
    try {
      const file = path.join(this.dir, "closed-runs.jsonl");
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) {
      this.log.warn("could not write the closed-runs log", { error: errorText(err) });
    }
  }

  removeTask(id: string): void {
    this.state.tasks = this.state.tasks.filter((t) => t.id !== id);
  }

  /** Paseo calls a computer something else now: so does everything that runs on it or was set there. True when any changed. */
  renameComputer(id: string, name: string): boolean {
    let changed = false;
    const named = (c: Computer | undefined): { computer?: Computer } => {
      if (c?.id !== id || c.name === name) return {};
      changed = true;
      return { computer: { ...c, name } };
    };
    const set = <T extends { source: Source }>(x: T): T => {
      const from = named(x.source.computer);
      return from.computer ? { ...x, source: { ...x.source, ...from } } : x;
    };
    const on = <T extends { computer?: Computer | undefined }>(x: T): T => ({ ...x, ...named(x.computer) });
    const reminders = this.state.reminders.map(set);
    const tasks = this.state.tasks.map(set).map(on);
    const series = this.state.series.map(set).map(on);
    const archive = this.state.archive.map(on);
    if (changed) Object.assign(this.state, { reminders, tasks, series, archive });
    return changed;
  }

  // --- recurring tasks ---------------------------------------------------------------------

  /** A recurring task's backstop (see `dormant`), or undefined. */
  backstopOf(seriesId: string): Task | undefined {
    return this.dormant.get(seriesId);
  }

  /** Sets (or, with null, drops) a recurring task's backstop. Saved with the next save. */
  setBackstop(seriesId: string, task: Task | null): void {
    if (task) this.dormant.set(seriesId, { ...task, dormant: { series: seriesId } });
    else this.dormant.delete(seriesId);
  }

  series(): readonly Series[] {
    return this.state.series;
  }

  getSeries(id: string): Series | undefined {
    return this.state.series.find((s) => s.id === id);
  }

  putSeries(series: Series): void {
    const i = this.state.series.findIndex((s) => s.id === series.id);
    if (i === -1) this.state.series.push(series);
    else this.state.series[i] = series;
    // Ended and cancelled ones are kept a while (Runs and the list still name them), then let go:
    // their runs stay, as tasks, wherever tasks are kept. Each computer has room of its own, as for tasks.
    const ended = this.state.series.filter((s) => s.computer?.id === series.computer?.id && (s.state === "ended" || s.state === "cancelled"));
    if (ended.length > KEEP_ENDED_SERIES) {
      const drop = new Set(ended.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, ended.length - KEEP_ENDED_SERIES).map((s) => s.id));
      this.state.series = this.state.series.filter((s) => !drop.has(s.id));
    }
  }

  backfill(): BackfillState {
    return this.state.backfill;
  }

  setBackfill(state: BackfillState): void {
    this.state.backfill = state;
  }
}

const finished = (t: Task) => t.state === "done" || t.state === "cancelled";
const over = (r: Reminder) => r.state === "done" || r.state === "dropped";

/**
 * How a one-off made from a recurring task's backstop begins (series.ts, BACKSTOP_HEAD): the series
 * recognises such one-offs by their brief, so theirs stays in the state file. (A test keeps the two in step.)
 */
export const BACKSTOP_MARK = "This is the backstop of a recurring task";

/**
 * Keeps `file` as `backup` before `file` is replaced: by a hard link (the same bytes, nothing
 * copied), else by a copy. At every step one of the two holds a whole state.
 */
function keepAsBackup(file: string, backup: string): void {
  try {
    fs.rmSync(backup, { force: true });
    fs.linkSync(file, backup);
  } catch {
    fs.copyFileSync(file, backup);
    fs.chmodSync(backup, 0o600);
  }
}

/** Syncs a folder's entries (a new file's name) where the platform allows it. */
function syncFolder(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Not supported everywhere; the file's own data is synced.
  }
}
