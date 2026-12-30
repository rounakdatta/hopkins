// Plugin settings, edited in Settings → Plugins → hopkins.
// Shipped to every client: keep it free of secrets.

import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** What hopkins does with a bill, by its status (docs/bills.md): only lists it, asks you to pay it or to check it, or closes it as done or as dropped. */
export const BILL_MEANINGS = ["list", "pay", "check", "done", "dropped"] as const;
export type BillMeaning = (typeof BILL_MEANINGS)[number];

/** The six statuses of docs/bills.md, and what each means: the settings' own until you change them. */
export const BILL_STATUSES = { upcoming: "list", due: "pay", unseen: "check", paid: "done", settled: "done", carried: "dropped" } as const satisfies Record<string, BillMeaning>;

/** The days before its due day a bill to pay comes back on, unless you name others. */
export const BILL_CALL_DAYS: readonly number[] = [3, 1, 0];

/** The furthest a bill's days can be from its due day. */
const BILL_DAYS_MAX = 31;

export const settingsSchema = z.object({
  /** IANA zone, e.g. "Asia/Kolkata". Empty means the host's zone. */
  timezone: z.string().default(""),
  /** Folders whose agents count as work. */
  workRoots: z.array(z.string()).default(["~/work"]),
  /** Used when only a day is given ("tomorrow") and for "morning". */
  morning: z.string().default("09:00"),
  /** Used for "evening" and "tonight". */
  evening: z.string().default("19:00"),
  clock: z.enum(["12h", "24h"]).default("12h"),
  /** Important reminders ping once more after this many unseen minutes. */
  importantRepingMinutes: z.number().int().min(5).max(720).default(30),
  /** Provider and model for the hopkins conversation. */
  threadModel: z.string().default("claude/claude-sonnet-5-5"),
  /** Permission mode for the hopkins conversation. Its own tools are pre-approved; anything else asks. */
  threadMode: z.string().default("default"),
  /** Working folder for the hopkins conversation. Empty means hopkins's own data folder. */
  threadCwd: z.string().default(""),
  /** Provider (and model, as "provider/model") for the agents that do tasks ("at 8pm, do the web check-in"). */
  taskModel: z.string().default("claude"),
  /** Their permission mode. Empty: the mode your new agents start in. Nobody watches a task, so it stops and reports when it needs you. */
  taskMode: z.string().default(""),
  /** Their thinking level ("max", "high"…). Empty: the provider's default. */
  taskThinking: z.string().default(""),
  /** Where personal tasks run, with your files, notes and memory. Empty: the folder of the conversation that asked. Work tasks run in the first work root. */
  personalFolder: z.string().default(""),
  /** Provider/model for the daily checks behind "until" reminders. Empty: the task model. */
  checkModel: z.string().default(""),
  /** A task due while hopkins was offline still starts if it is back within this many minutes; later, it waits for "run it now". */
  taskGraceMinutes: z.number().int().min(1).max(1440).default(180),
  /** A run is "quiet" after this many minutes with no sign of progress (shown on its card, nothing more). */
  quietMinutes: z.number().int().min(1).max(1440).default(20),
  /** A run in a turn is "stalled" after this many minutes with no sign of progress; you are told once. Runs have no time limit. */
  stallMinutes: z.number().int().min(2).max(2880).default(60),
  /** How many times a run that died is picked up again before its task counts as failed. */
  maxResumes: z.number().int().min(0).max(20).default(5),
  /** Heavy runs (builds, browsers, media) working at once; never more than the host's cores. */
  maxHeavyRuns: z.number().int().min(1).max(32).default(2),
  /** All runs working at once; 0 for no limit. */
  maxRuns: z.number().int().min(0).max(64).default(0),
  /** The host's real cores, when it reports more than it has (a shared or throttled host); 0 to read them. */
  hostCores: z.number().min(0).max(256).default(0),
  /** No new run starts while the host's 1-minute load per core is above this (at most 45 minutes per task); 0 for no check. */
  maxLoadPerCore: z.number().min(0).max(64).default(2),
  /** No new run starts while less than this share of memory is free, in percent; 0 for no check. */
  minFreeMemoryPercent: z.number().int().min(0).max(90).default(10),
  /** Quiet hours start ("23:00"). Task news that can wait is held and sent as one note when they end; anything that needs you, or really failed, still comes at once. Empty: no quiet hours. */
  quietFrom: z.string().default(""),
  /** Quiet hours end ("07:30"). */
  quietUntil: z.string().default(""),
  /** While anything runs, a short note on each run every this many hours, never at night; 0 for none. */
  digestHours: z.number().int().min(0).max(24).default(2),
  /** Finished runs are archived in Paseo (never deleted) this many days after they finish; 0 to leave them. */
  archiveRunsAfterDays: z.number().int().min(0).max(365).default(14),
  /**
   * Close a run's tab once its work is done: this long after its report reached the hopkins
   * conversation. Closing archives it in Paseo, as the tab's own close does: nothing is deleted, and
   * Runs and Paseo's search still open it. A run that needs you, didn't work, or that you typed into
   * stays open.
   */
  closeDoneRuns: z.boolean().default(true),
  /** Seconds between a run's report reaching you and its tab closing (a tab you are looking at waits longer). */
  closeDoneRunsAfterSeconds: z.number().int().min(0).max(86_400).default(60),
  /** An address that lists your bills as JSON (docs/bills.md): each unpaid one stays under Needs you until it says it is paid. Empty: none. */
  billsUrl: z.string().default(""),
  /** The days before its due day when a bill to pay comes back, in the morning (0: the day itself). It also goes out when it arrives. Empty: 3, 1 and 0. */
  billCallDays: z.array(z.number().int().min(0).max(BILL_DAYS_MAX)).default([...BILL_CALL_DAYS]),
  /** And each day it is late. */
  billCallLate: z.boolean().default(true),
  /** From this many days before its due day a bill is important (one more ping if unopened), and no put-off sleeps through its calls. */
  billImportantDays: z.number().int().min(0).max(BILL_DAYS_MAX).default(1),
  /** Each status the feed sends, and what it means. A feed that sends any other is refused whole. Empty: the six of docs/bills.md. */
  billStatuses: z.record(z.string().min(1), z.enum(BILL_MEANINGS)).default({ ...BILL_STATUSES }),
  /**
   * More than one computer (docs/design/computers.md). This one's chats use the hopkins on another
   * computer, and this hopkins keeps nothing itself. The other one has to name this one in `chatsFrom`.
   */
  useAnother: z.boolean().default(false),
  /** The computers connected to this Paseo whose chats may use this hopkins, each by its id or by the name Paseo shows. */
  chatsFrom: z.array(z.string()).default([]),
  /** Stop delivering (reminders still queue up and arrive when resumed). */
  paused: z.boolean().default(false),
  /** Notice open loops in conversations and suggest them (needs a model key). */
  noticing: z.boolean().default(true),
  /**
   * The small model used for noticing. Its endpoint and key live together in a private file on the
   * daemon host (see README), never here: any connected app can edit settings.
   */
  llmModel: z.string().default("claude-haiku-5-5"),
  /** Extra folders of memory notes to read when looking through history (Claude Code's own are found automatically). */
  memoryDirs: z.array(z.string()).default([]),
  /** How far back "look through past conversations" reads. */
  historyDays: z.number().int().min(1).max(3650).default(120),
});

export type HopkinsSettings = z.infer<typeof settingsSchema>;

export const hopkinsSettings = defineSettings({
  id: "hopkins",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});

// --- the bills fields, as text ---------------------------------------------------------------

/** "3 days before it's due", "The day before it's due", "The day it's due". */
export const daysBeforeDue = (days: number) => (days === 0 ? "The day it's due" : days === 1 ? "The day before it's due" : `${days} days before it's due`);

const parts = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** "3, 1, 0": the days, furthest first; or, as a string, what is wrong with them. */
export function parseCallDays(text: string): number[] | string {
  const days = parts(text);
  if (days.some((d) => !/^\d+$/.test(d) || Number(d) > BILL_DAYS_MAX)) return `Whole days from 0 to ${BILL_DAYS_MAX}, separated by commas.`;
  return [...new Set(days.map(Number))].sort((a, b) => b - a);
}

/** "due: pay, paid: done": what each status means; or, as a string, what is wrong with it. Empty: none, which reads as the six. */
export function parseBillStatuses(text: string): Record<string, BillMeaning> | string {
  const pairs: [string, BillMeaning][] = [];
  for (const part of parts(text)) {
    const [, status = "", meaning = ""] = /^(.+?)\s*:\s*(\S*)$/.exec(part) ?? [];
    if (!status) return "Write each as status: meaning, such as “due: pay”.";
    const known = BILL_MEANINGS.find((m) => m === meaning.toLowerCase());
    if (!known) return `“${status}” needs one of pay, check, list, done or dropped.`;
    if (pairs.some(([s]) => s === status)) return `“${status}” is there twice.`;
    pairs.push([status, known]);
  }
  return Object.fromEntries(pairs);
}

export const billStatusesText = (statuses: Readonly<Record<string, BillMeaning>>) =>
  Object.entries(statuses)
    .map(([status, meaning]) => `${status}: ${meaning}`)
    .join(", ");
