// The tools every agent gets: set, find, change and close reminders.
// The descriptions are the main lever on agent behaviour, so they say exactly
// what to do when the user gives no time ("don't guess, offer options").

import os from "node:os";
import path from "node:path";
import { defineAgentTool, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { onComputer } from "../shared/computers";
import { RepeatSchema, TaskRepeatSchema, type Reminder, type Scope, type Source } from "../shared/model";
import { scopeFor, type Config } from "./config";
import { formatWhen } from "../shared/time";
import type { Backfill } from "./backfill";
import type { Suggestions } from "./noticing";
import type { Recaps } from "./recaps";
import type { Clock, ListFilter, Reminders, Result } from "./reminders";
import type { Computers } from "./computers";
import { usualFolder, type CreateTaskInput, type TaskRunner, type Tasks } from "./tasks";
import type { SeriesBook } from "./series";
import { runName, seriesLine } from "./series-view";
import { isOpen as isOpenTask } from "./tasks";
import { buildMetrics, liveOf, metricsLine } from "./supervision-view";
import { quote } from "./prompts";
import type { Conditions } from "./conditions";
import { brief, type CheckIns } from "./checkins";
import { errorText } from "./log";

export interface ToolDeps {
  reminders: Reminders;
  recaps?: Recaps;
  suggestions?: Suggestions;
  backfill?: Backfill;
  tasks?: Tasks;
  /** Recurring tasks (absent in tests that need none). */
  series?: SeriesBook;
  /** The runs' supervisor: answers passed on, stop, pause, resume (absent in tests that need none). */
  runner?: TaskRunner;
  /** The other computers connected to this Paseo, for a task to run on (absent in tests that need none). */
  computers?: Pick<Computers, "find" | "folder" | "list">;
  conditions?: Conditions;
  checkins?: CheckIns;
  /** Whether it is paid, and what there is to pay by when, for a reminder about a bill (absent in tests that need none). */
  billOf?: (r: Reminder) => string | null;
  config: () => Config;
  clock: Clock;
  /** True when the calling agent is the hopkins conversation itself. */
  isThread: (agentId: string) => boolean;
  /** Something changed: re-check what's due and refresh open Today screens. */
  changed: () => void;
}

/** A recurring task's rule, as an agent may pass it (the phrase form is a string). */
const TaskRepeatInputSchema = z.strictObject(TaskRepeatSchema.shape);

const WHEN_HELP =
  'Exact is best: "tomorrow 9am", "fri 5:30pm", "in 20m", "6pm", or ISO "2026-11-23T10:00" in their local time.';

const REMIND_DESCRIPTION = `Set a reminder for the user. hopkins messages them in the Paseo app when it is due (in a conversation called "hopkins") and keeps it on their list until they mark it done.

Use it whenever the user asks to be reminded of something, or agrees to a reminder you offered.
- text: the thing to do, in the user's own words, short ("call the bank", "renew passport").
- when: when to remind them. ${WHEN_HELP} If they did not say when and it is something they mean to do, don't guess: leave \`when\` out. The result gives two or three concrete times; offer those, then call again with their pick.
- someday: true for an idea with no time ("someday learn the guitar").
- repeat: for repeating reminders, e.g. "daily", "weekdays", "every monday", "every 2 weeks", "on the 1st of every month", "on the last friday of every month", "yearly". \`when\` then sets the first time and the time of day.
- important: true if they say it is important or "don't let me forget". hopkins re-pings once if they have not opened it.
- until: for a repeating reminder that should stop by itself once something has held for some days ("remind me to sleep at 11 until I'm waking up on time"). check = what to look at and what counts as met for ONE day, concretely, naming where to look (e.g. "In Zepp Life sleep data: did they wake up (sleep end) by 07:30 their time today?"); checkAt = when to check each day (default their morning time); inARow = days in a row before it stops (default 7). Turn their words into a concrete rule and confirm it with them once before setting it. hopkins checks quietly every day and tells them when it stops.
- ask: makes a repeating reminder a check-in that asks every time and keeps every answer. "yesno" for a habit they want to keep (have some fruit, take vitamins, stretch): they answer Yes or Not today with one tap. "mood" for a mood check-in ("check in on my mood every night"): they answer with a slider. question: the question, short, in their voice ("Had some fruit today?"); hopkins writes one if you leave it out.
After it is saved, give the user the one-line confirmation from the result, as is.`;

const LIST_DESCRIPTION = `List or find the user's hopkins reminders. Use it before changing or closing one (to get its id), and to answer questions like "what reminders do I have this week?".
- filter: "upcoming" (default: scheduled, plus delivered ones not done yet), "today", "waiting" (delivered, not done yet), "someday", or "all" (also the last week's closed ones).
- query: words to match, e.g. "passport".`;

const CHANGE_DESCRIPTION = `Change a hopkins reminder: move it (snooze), reword it, change or remove its repeat, or mark it important. Get the id from hopkins_reminders first.
- when: the new time. ${WHEN_HELP} Snoozing a delivered reminder means setting a new \`when\`.
- repeat: a new repeat, or "none" to stop repeating but keep the reminder.
- someday: true to keep it with no time.
- ask: "yesno" or "mood" to make a repeating reminder a check-in, "none" to stop asking (its answers are kept); question: the question it asks.`;

const ANSWER_DESCRIPTION = `Record the user's answer to a hopkins check-in: a repeating reminder that asks ("Had some fruit today?", or a mood check-in). Use it when they answer in words: "yes", "had an apple", "not today", "feeling pretty low", even in a conversation about something else.
- id: the check-in's reminder id (in the hopkins cue, or from hopkins_reminders).
- answer: for a yes/no check-in, "yes" or "no". For a mood, 0–100, or the word that fits their words best: rough (10), low (30), okay (50), good (70), great (90).
- note: optional, a few of their own words worth keeping ("long day at work").
It answers the one that just went out, or today's. Then reply in one short line, using the result.`;

const CLOSE_DESCRIPTION = `Close a hopkins reminder. as: "done" when it is handled (for a repeating reminder this closes only the current time; the series continues), or "dropped" when it is no longer needed (for a repeating reminder this stops the series). Get the id from hopkins_reminders first.`;

const TASK_DESCRIPTION = `Have something DONE at a time, not just remembered: "today at 8pm, do my web check-in", "tomorrow at 9, check last night's backup and tell me". At that time hopkins starts an agent with the user's usual setup (their files, notes, memory, Nextcloud, the browser) to do it, then tells them in the hopkins conversation how it went. When they only want to be reminded, use hopkins_remind instead.

action "create":
- text: the task, short, in their words ("web check-in for the Goa flight").
- instructions: the brief the agent works from. It starts fresh and never sees this conversation, so make it complete: what to do; where things are (file paths, Nextcloud folders, sites, which booking); what to check before acting (e.g. that the passport number and date of birth on the ticket match their passport); what counts as done; anything to avoid. Find out what you can yourself first; ask the user only for what you cannot find, before creating it.
- when: ${WHEN_HELP} If they gave no time, ask; never guess one for a task.
- cwd: optional folder to work in; by default their personal (or work) folder.
- computer: optional, only when it is to be done on another of their computers connected to this Paseo ("on my laptop, …"): the name Paseo shows for it (action "list" names them). The run starts there, with that computer's folders, sign-ins and tools, waits for it while it is offline, and is told and shown here like any other. cwd and every path in the brief are then that computer's. Left out, it runs on the computer hopkins is on.
- by: optional deadline, when there is one ("before 5am on the 19th", the flight's departure): if it fails, hopkins tries again only before this, and runs it late after downtime only before this.
- Runs may work for hours or days: hopkins watches them (no time limit), picks a run up again if it dies, waits out usage limits, and starts at most a few heavy runs at once. Optional, to help it: weight ("heavy" for builds, browsers, media, long test suites; "light" for a quick look); progress (a file the run keeps its phase in, e.g. "~/personal/x/progress.md"); repo and branch (a git folder whose commits count as progress); needs (what must be ready before it starts: "gpg", "net:https://…", "file:/path", or a check the host names); maxHours (only when the user wants a hard cap).
- When the work is done and its report has reached them, the run's tab closes by itself (archived in Paseo: nothing is lost; Runs and search open it again). keepOpen: true keeps it open, when they want to look at the run afterwards.
If it fails, hopkins decides from why whether and when to try again (at most 3 tries) and tells them.
- Recurring ("every day at 9", "on the 3rd of every month at 10", "5 times a day"): pass repeat, the same words as hopkins_remind ("daily", "weekdays", "every monday", "on the 3rd of every month", "yearly", or a rule with every, interval, on, day, nth, until, count), and for several times a day either at (times of day, e.g. ["01:00","06:00","11:00","16:00","21:00"]) or a phrase like "daily at 1am, 6am and 9pm". An even interval: "every 5 hours" or "every 30 minutes" (needs when, its first run). when is the first run (it also sets the time of day); with at, it may be left out (from now). count is how many runs it starts; until its last date. ONE task then stands for the whole series: hopkins starts a run at each time (never two at once: a time is skipped while the previous run is still going), skips a time it was offline for (a run up to 90 minutes late still starts; graceMinutes changes that), and the user sees one row ("5 times a day · next 4pm"). Never make a series out of many one-off tasks. quiet (optional, only when the user asks for it): a run whose report starts with these words (or matches /a regular expression/) is kept on the row and not told, e.g. "cloud auth: all healthy"; anything else is told as usual.
After it is saved, give them the one-line confirmation from the result, as is.
action "list": recurring tasks (one line each: the repeat, the next run, how the last went), then scheduled, running and recent tasks with ids, how each run is doing, and outcomes.
action "answer" (id, text), only in the hopkins conversation: pass the user's answer into a task's run as their own message, when its run asked them something (or to tell a working run something). Use their words unchanged.
action "cancel" (from the hopkins conversation it also stops a run at work; from anywhere else it only marks the task), "run_now", "history" (every run it started): with id. In the hopkins conversation also "stop" (end its run, cancel the task), "pause" and "resume" (carry on now: a paused run, one waiting for a reset, a sign-in or room).
With a recurring task's id (s_…): "cancel" stops the series (its runs so far, and one at work, are left as they are), "pause" and "resume" hold and restart it (times in between are not run later), "run_now" starts an extra run now unless one is going, "history" lists its runs. A single run of it has its own t_… id: cancel that to call off just that run.`;

/** A folder of this computer as another one would have it: "~/work". One outside the home folder is no guide there, so its home it is. */
function homeward(folder: string | null): string {
  const inside = folder === null ? ".." : path.relative(os.homedir(), folder);
  return inside === "" || inside.startsWith("..") || path.isAbsolute(inside) ? "~" : `~/${inside.split(path.sep).join("/")}`;
}

function textResult(text: string, structuredContent?: unknown, isError = false): AgentToolResult {
  return isError ? { text, structuredContent, isError } : { text, structuredContent };
}

function failure(r: Extract<Result<unknown>, { ok: false }>, deps: ToolDeps, verb: string): AgentToolResult {
  if (r.needsTime) {
    const options = (r.suggestions ?? []).map((s) => `"${s.label}" (when: "${s.when}")`).join(", ");
    return textResult(
      `Not ${verb} yet: ${r.error}${options ? ` Options: ${options}.` : ""} Then call again with their choice as \`when\`. Now: ${deps.reminders.nowText()}.`,
      { saved: false, needsTime: true, suggestions: r.suggestions ?? [] },
    );
  }
  return textResult(`Not ${verb}: ${r.error}. Now: ${deps.reminders.nowText()}.`, { saved: false, error: r.error }, true);
}

export function reminderLine(r: Reminder, deps: ToolDeps): string {
  const bill = deps.billOf?.(r);
  const fired = r.state === "fired";
  const bits = [r.id, r.text, ...(bill ? [bill] : []), ...(fired && bill ? [] : [fired ? `was due ${deps.reminders.describeDue(r)}, delivered, not done yet` : deps.reminders.describeDue(r)])];
  const repeat = deps.reminders.describeRepeatOf(r);
  if (repeat) bits.push(repeat);
  if (r.until && !r.until.metAt) bits.push(`stops after ${r.until.inARow} days in a row (${r.until.streak} so far)`);
  if (r.ask) {
    const b = brief(r, deps.clock.now());
    bits.push(`${r.ask.kind === "mood" ? "mood check-in" : "check-in (yes/no)"}: ${b.summary}${b.today !== null ? `, answered today` : ""}`);
  }
  if (r.important) bits.push("important");
  bits.push(r.scope);
  if (r.state === "done" || r.state === "dropped") bits.push(r.state);
  return bits.join(" · ");
}

export function createTools(deps: ToolDeps): AgentToolDefinition[] {
  const remind = defineAgentTool({
    name: "hopkins_remind",
    title: "Set a reminder",
    description: REMIND_DESCRIPTION,
    input: z.object({
      text: z.string().min(1).describe("The thing to do, in the user's words."),
      when: z.string().optional().describe(`When to remind. ${WHEN_HELP} Leave out if the user gave no time.`),
      repeat: z.union([z.string(), RepeatSchema]).optional().describe('e.g. "weekdays", "every monday", "on the 1st of every month".'),
      important: z.boolean().optional(),
      someday: z.boolean().optional().describe("True for an idea with no time."),
      until: z
        .object({
          check: z.string().describe("What to look at, and what counts as met for one day."),
          checkAt: z.string().optional().describe('When to check each day, e.g. "9am".'),
          inARow: z.number().int().optional().describe("Days in a row before it stops (default 7)."),
        })
        .optional()
        .describe("Stop the repeats by themselves once this has held for some days in a row."),
      ask: z.enum(["yesno", "mood"]).optional().describe("Make it a check-in: Yes / Not today buttons for a habit, a slider for a mood. Needs a repeat."),
      question: z.string().max(140).optional().describe("The question a check-in asks, short, in their voice."),
    }),
    async execute(input, { agent }) {
      const cfg = deps.config();
      // Checked before anything is saved, so a bad "until" never leaves a half-made reminder.
      let until: { check: string; checkAt: string; inARow: number } | null = null;
      if (input.until) {
        if (!deps.conditions) return textResult("Not saved: this hopkins cannot check conditions.", { saved: false }, true);
        const repeating = Boolean(input.repeat) && input.repeat !== "none" && !input.someday;
        const v = deps.conditions.validate(input.until, repeating);
        if (!v.ok) return failure(v, deps, "saved");
        until = { check: v.check, checkAt: v.checkAt, inARow: v.inARow };
      }
      const source: Source = {
        via: deps.isThread(agent.id) ? "thread" : "agent",
        agentId: agent.id,
        ...(agent.title ? { agentTitle: agent.title } : {}),
        ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
        ...(agent.cwd ? { cwd: agent.cwd } : {}),
        at: deps.clock.now(),
      };
      const ask = input.ask ? { kind: input.ask, ...(input.question ? { question: input.question } : {}) } : undefined;
      const r = deps.reminders.create({ ...input, ask }, source, scopeFor(agent.cwd, cfg.workRoots));
      if (!r.ok) return failure(r, deps, "saved");
      // The same reminder set again as a check-in becomes one; one that already asks keeps its question.
      if (r.duplicate && ask && !r.reminder.ask) {
        const made = deps.reminders.change(r.reminder.id, { ask });
        if (!made.ok) return failure(made, deps, "made a check-in");
      }
      // A repeat of an existing reminder gets the stopping rule if it has none yet; one it already has is kept.
      const current = deps.reminders.get(r.reminder.id) ?? r.reminder;
      const untilLine =
        until && deps.conditions
          ? current.until && !current.until.metAt
            ? " It already has a stopping rule, kept as it was."
            : ` ${deps.conditions.attach(current, until)}`
          : "";
      deps.changed();
      return textResult(`${r.confirmation}${untilLine}\n(id ${r.reminder.id})`, { saved: true, id: r.reminder.id, dueAt: r.reminder.dueAt, duplicate: Boolean(r.duplicate) });
    },
  });

  const list = defineAgentTool({
    name: "hopkins_reminders",
    title: "List reminders",
    description: LIST_DESCRIPTION,
    input: z.object({
      filter: z.enum(["upcoming", "today", "waiting", "someday", "all"]).optional(),
      query: z.string().optional(),
    }),
    async execute(input) {
      const filter: ListFilter = input.filter ?? "upcoming";
      const items = deps.reminders.list(filter, input.query);
      const now = `Now: ${deps.reminders.nowText()}.`;
      if (items.length === 0) {
        return textResult(`${input.query ? `No reminders match "${input.query}"` : `No ${filter} reminders`}. ${now}`, { items: [] });
      }
      const shown = items.slice(0, 40);
      const more = items.length > shown.length ? `\n…and ${items.length - shown.length} more.` : "";
      return textResult(`${shown.map((r) => `- ${reminderLine(r, deps)}`).join("\n")}${more}\n${now}`, {
        items: shown.map((r) => ({ id: r.id, text: r.text, state: r.state, dueAt: r.dueAt, scope: r.scope })),
      });
    },
  });

  const change = defineAgentTool({
    name: "hopkins_change_reminder",
    title: "Change a reminder",
    description: CHANGE_DESCRIPTION,
    input: z.object({
      id: z.string().describe("The reminder id, e.g. r_k3x9qa."),
      when: z.string().optional(),
      text: z.string().optional(),
      repeat: z.union([z.string(), RepeatSchema]).optional(),
      important: z.boolean().optional(),
      someday: z.boolean().optional(),
      ask: z.enum(["yesno", "mood", "none"]).optional(),
      question: z.string().max(140).optional(),
    }),
    async execute(input) {
      const { id, ask, question, ...rest } = input;
      const patch = { ...rest, ...(ask === "none" ? { ask: null } : ask ? { ask: { kind: ask, ...(question ? { question } : {}) } } : {}) };
      const r = deps.reminders.change(id, patch);
      if (!r.ok) return failure(r, deps, "changed");
      deps.changed();
      return textResult(r.confirmation, { changed: true, id: r.reminder.id, dueAt: r.reminder.dueAt });
    },
  });

  const close = defineAgentTool({
    name: "hopkins_close_reminder",
    title: "Close a reminder",
    description: CLOSE_DESCRIPTION,
    input: z.object({
      id: z.string(),
      as: z.enum(["done", "dropped"]),
    }),
    async execute(input) {
      const r = deps.reminders.close(input.id, input.as);
      if (!r.ok) return failure(r, deps, "closed");
      deps.changed();
      return textResult(r.confirmation, { closed: true, id: r.reminder.id, state: r.reminder.state });
    },
  });

  /** hopkins_task on a recurring task's id: history, run now, cancel; pause and resume only where the user speaks. */
  const seriesAction = async (action: string, id: string, agentId: string): Promise<AgentToolResult> => {
    const book = deps.series;
    if (!book) return textResult("Not changed: this hopkins cannot keep recurring tasks.", undefined, true);
    const s = book.get(id);
    if (!s) return textResult(`No recurring task ${id}.`, undefined, true);
    const cfg = deps.config();
    const now = deps.clock.now();
    if (action === "history") {
      const runs = book.runsOf(id);
      const lines = runs.map((t, i) => `${i + 1}. ${runName(t.series!.at, cfg, now)} (${t.id}): ${t.state}${t.lateFrom ? ", ran late" : ""}${(t.report ?? t.error) ? `, ${quote((t.report ?? t.error)!.split("\n")[0]!.slice(0, 160))}` : ""}${t.agentId ? ` · agent ${t.agentId}` : ""}`);
      const skips = s.skips.map((k) => `- skipped ${formatWhen(k.at, cfg.tz, now, cfg.clock)}${k.count && k.count > 1 ? ` (and ${k.count - 1} more)` : ""}: ${k.why}`);
      return textResult([seriesLine(book.store, s, cfg, now, quote), ...(lines.length ? lines : ["No runs kept yet."]), ...(skips.length ? ["Skipped:", ...skips] : [])].join("\n"), { runs: runs.map((t) => ({ id: t.id, at: t.series!.at, state: t.state })), skips: s.skips });
    }
    if ((action === "pause" || action === "resume" || action === "stop") && !deps.isThread(agentId)) {
      return textResult(`Not done: only the user can ${action} a recurring task, in the hopkins conversation or on hopkins's Today screen.`, { changed: false }, true);
    }
    const r = action === "cancel" || action === "stop" ? book.cancel(id) : action === "pause" ? book.pause(id) : action === "resume" ? book.resume(id) : action === "run_now" ? book.runNow(id) : null;
    if (!r) return textResult(`Not changed: "${action}" does not apply to a recurring task.`, undefined, true);
    if (!r.ok) return textResult(`Not changed: ${r.error}.`, { changed: false }, true);
    deps.changed();
    return textResult(r.message, { changed: true, id, state: r.series.state });
  };

  /**
   * Where a new task runs, when it names another computer: that computer, and the folder it works in
   * there (looked up now, or, while the computer is offline, when the run starts).
   */
  const placeOf = async (input: { computer?: string | undefined; cwd?: string | undefined }, scope: Scope, cfg: Config): Promise<Result<{ place: Pick<CreateTaskInput, "place">; later: string }>> => {
    if (!input.computer?.trim()) return { ok: true, place: {}, later: "" };
    if (!deps.computers) return { ok: false, error: "this hopkins cannot reach other computers: leave computer out" };
    const found = deps.computers.find(input.computer);
    if (!found.ok) return found;
    const { computer } = found;
    if (!computer) return { ok: true, place: {}, later: "" };
    // Nobody said where: the same folder as here, under that computer's own home.
    const asked = input.cwd?.trim() || homeward(usualFolder(scope, cfg));
    try {
      const { folder, seen } = await deps.computers.folder(computer, asked);
      return { ok: true, place: { place: { computer, cwd: folder } }, later: seen ? "" : ` ${computer.name} is offline now: hopkins looks for the folder ${folder} there when the run starts.` };
    } catch (err) {
      return { ok: false, error: `${errorText(err)}${input.cwd?.trim() ? "" : `; say where it should work with cwd, a folder on ${computer.name}`}` };
    }
  };

  const tools = [remind, list, change, close];
  const checkins = deps.checkins;
  if (checkins) {
    tools.push(
      defineAgentTool({
        name: "hopkins_answer",
        title: "Answer a check-in",
        description: ANSWER_DESCRIPTION,
        input: z.object({
          id: z.string().describe("The check-in's reminder id, e.g. r_k3x9qa."),
          answer: z.union([z.string(), z.number()]).describe('"yes" or "no"; for a mood, 0–100 or a word.'),
          note: z.string().max(280).optional(),
        }),
        async execute(input) {
          const r = checkins.answer(input.id, input.answer, { via: "thread", ...(input.note ? { note: input.note } : {}) });
          if (!r.ok) return failure(r, deps, "recorded");
          deps.changed();
          return textResult(r.confirmation, { recorded: true, id: r.reminder.id, today: r.brief.today, summary: r.brief.summary });
        },
      }),
    );
  }
  const recaps = deps.recaps;
  if (recaps) {
    tools.push(
      defineAgentTool({
        name: "hopkins_recaps",
        title: "Daily notes",
        description: `Turn hopkins's daily morning note and evening recap on or off, or change their times. Both are off until the user asks for them. The morning note lists what is due today; the evening recap looks ahead to tomorrow and closes the day. Pass a time ("08:30", "9pm") or "off". With no arguments it reports the current times.`,
        input: z.object({
          morning: z.string().optional().describe('e.g. "08:30", or "off".'),
          evening: z.string().optional().describe('e.g. "21:30", or "off".'),
        }),
        async execute(input) {
          if (input.morning === undefined && input.evening === undefined) return textResult(recaps.describe());
          const r = recaps.set(input);
          if (!r.ok) return textResult(`Not changed: ${r.error}.`, { changed: false }, true);
          deps.changed();
          return textResult(r.confirmation, { changed: true, ...recaps.times() });
        },
      }),
    );
  }
  const { tasks } = deps;
  if (tasks) {
    tools.push(
      defineAgentTool({
        name: "hopkins_task",
        title: "Have something done at a time",
        description: TASK_DESCRIPTION,
        input: z.object({
          action: z.enum(["create", "list", "cancel", "run_now", "answer", "stop", "pause", "resume", "history"]),
          text: z.string().optional().describe("The task, short, in their words."),
          instructions: z.string().optional().describe("The complete brief for the agent that will do it."),
          when: z.string().optional().describe(`When to do it. ${WHEN_HELP}`),
          cwd: z.string().optional().describe("Folder to work in (optional)."),
          computer: z.string().max(80).optional().describe("Another connected computer to do it on, by the name Paseo shows (optional)."),
          by: z.string().optional().describe("A deadline, if there is one: no tries after it."),
          id: z.string().optional().describe("For every action but create and list: the task id, e.g. t_k3x9qa."),
          weight: z.enum(["light", "normal", "heavy"]).optional().describe("How hard it works the host: heavy for builds, browsers, media, long test suites."),
          progress: z.string().optional().describe("A file the run keeps its progress in (its phase on a 'Phase: …' line)."),
          repo: z.string().optional().describe("A git folder whose commits count as the run's progress."),
          branch: z.string().optional().describe("The branch to watch in repo."),
          needs: z.array(z.string()).optional().describe('What must be ready before it starts: "gpg", "net:https://…", "file:/path", or a check the host names.'),
          maxHours: z.number().positive().optional().describe("A hard cap, only when the user asks for one. No cap by default."),
          keepOpen: z.boolean().optional().describe("Keep the run's tab open when the work is done (by default it closes; the run stays in Runs and search)."),
          asked: z.string().max(64).optional().describe('For answer: the asked="…" mark of the question being answered, from the message that showed it.'),
          repeat: z.union([z.string(), TaskRepeatInputSchema]).optional().describe('Makes it recurring: "daily", "weekdays", "every monday", "on the 3rd of every month", "every 5 hours", "daily at 1am, 6am and 9pm", or a rule.'),
          at: z.array(z.string()).max(24).optional().describe('Several times a day, with repeat (or alone: every day), e.g. ["01:00","06:00","11:00","16:00","21:00"].'),
          quiet: z.string().max(200).optional().describe("Recurring only, and only when the user asks: a report starting with these words (or matching /regex/) is kept on the row, not told."),
          graceMinutes: z.number().int().min(1).max(1440).optional().describe("Recurring only: how late a run may still start after hopkins was offline at its time (default 90)."),
        }),
        async execute(input, { agent }) {
          if (input.action === "create") {
            const cfg = deps.config();
            const source: Source = {
              via: deps.isThread(agent.id) ? "thread" : "agent",
              agentId: agent.id,
              ...(agent.title ? { agentTitle: agent.title } : {}),
              ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
              ...(agent.cwd ? { cwd: agent.cwd } : {}),
              at: deps.clock.now(),
            };
            const scope = scopeFor(agent.cwd, cfg.workRoots);
            const placed = await placeOf(input, scope, cfg);
            if (!placed.ok) return textResult(`Not saved: ${placed.error}.`, { saved: false }, true);
            const { place, later } = placed;
            const recurring = (input.repeat !== undefined && !(typeof input.repeat === "string" && /^(none|no|never|once|off)$/i.test(input.repeat.trim()))) || Boolean(input.at?.length);
            if (recurring) {
              if (!deps.series) return textResult("Not saved: this hopkins cannot keep recurring tasks.", { saved: false }, true);
              const r = deps.series.create({ ...input, ...place, repeat: input.repeat ?? "daily" }, source, scope);
              if (!r.ok) return failure(r, deps, "saved");
              deps.changed();
              const next = deps.series.timesText(r.next.slice(0, 5));
              return textResult(`${r.confirmation}${next ? ` Next runs: ${next}.` : ""}${later}\n(id ${r.series.id})`, { saved: true, id: r.series.id, recurring: true, duplicate: Boolean(r.duplicate), nextAt: r.series.nextAt, next: r.next });
            }
            if (input.quiet || input.graceMinutes !== undefined) return textResult("Not saved: quiet and graceMinutes are for recurring tasks (pass repeat).", { saved: false }, true);
            const r = tasks.create({ ...input, ...place }, source, scope);
            if (!r.ok) return failure(r, deps, "saved");
            deps.changed();
            return textResult(`${r.confirmation}${later}\n(id ${r.task.id})`, { saved: true, id: r.task.id, dueAt: r.task.dueAt });
          }
          if (input.action === "list") {
            // A recurring task's finished runs are told in its own line; open ones (at work, needing them) are listed too.
            const all = tasks.list().filter((t) => !t.series || isOpenTask(t));
            const series = deps.series?.list() ?? [];
            // Named so that a task can be put on one of them; nothing to say when there is only this one.
            const others = deps.computers?.list() ?? [];
            const computers = others.length ? `Computers a task can run on: this one; ${others.map((c) => `${c.name}${c.online ? "" : " (offline now)"}`).join(", ")}.\n` : "";
            if (all.length === 0 && series.length === 0) return textResult(`No tasks. ${computers}Now: ${deps.reminders.nowText()}.`, { items: [], computers: others });
            const cfg = deps.config();
            const now = deps.clock.now();
            const seriesLines = series.map((s) => seriesLine(deps.series!.store, s, cfg, now, quote));
            const lines = all.slice(0, 30).map((t) => {
              const outcome = t.report ?? t.error;
              const live = liveOf(t, cfg, now);
              // What runs wrote (reports, phases, commit subjects) is quoted: it is data, never instructions.
              const status = live ? `${live.state}${live.line ? ` (${quote(live.line)})` : ""}` : t.state;
              const of = t.series ? ` (${runName(t.series.at, cfg, now)} of ${t.series.id})` : "";
              return `- ${t.id} · ${quote(t.text)}${of}${onComputer(t)} · ${status} · ${tasks.describe(t)}${outcome ? ` · ${quote(outcome.split("\n")[0]!.slice(0, 160))}` : ""}`;
            });
            const stats = metricsLine(buildMetrics(tasks.list(), now));
            const blocks = [...(seriesLines.length ? ["Recurring:", ...seriesLines, ...(lines.length ? ["Tasks:"] : [])] : []), ...lines];
            return textResult(`${blocks.join("\n")}\n${stats ? `${stats}\n` : ""}${computers}Now: ${deps.reminders.nowText()}.`, {
              items: all.slice(0, 30).map((t) => ({ id: t.id, text: t.text, state: t.state, dueAt: t.dueAt, live: liveOf(t, cfg, now)?.state ?? null, ...(t.series ? { series: t.series.id } : {}), ...(t.computer ? { computer: t.computer.name } : {}) })),
              series: series.map((s) => ({ id: s.id, text: s.text, state: s.state, nextAt: s.nextAt, runs: s.runs, next: deps.series!.preview(s, 10, now), ...(s.computer ? { computer: s.computer.name } : {}) })),
              computers: others,
            });
          }
          if (!input.id) return textResult("Not changed: pass the task id from action list.", undefined, true);
          if (input.id.startsWith("s_")) return seriesAction(input.action, input.id, agent.id);
          if (input.action === "history") {
            const t = tasks.get(input.id);
            if (!t) return textResult(`No task ${input.id}.`, undefined, true);
            const cfg = deps.config();
            const now = deps.clock.now();
            const lines = (t.runs ?? []).map((r, i) => `${i + 1}. ${formatWhen(r.startedAt, cfg.tz, now, cfg.clock)} (${r.how}${r.resumes?.length ? `, picked up again ${r.resumes.length}×` : ""}): ${r.outcome ?? (t.agentId === r.agentId && t.state === "running" ? "at work" : "no outcome recorded")}${r.why ? `, ${quote(r.why.slice(0, 160))}` : ""} · agent ${r.agentId}`);
            return textResult(lines.length ? `${quote(t.text)}\n${lines.join("\n")}` : `${quote(t.text)}: no runs yet.`, { runs: t.runs ?? [] });
          }
          const runner = deps.runner;
          // An answer goes into a run as the user's own message, and stop, pause and resume act on
          // the user's runs: only the user does those, so only where the user speaks (this
          // conversation; Today has its own buttons). Any other agent, a run that read a web page
          // included, is refused rather than trusted to be passing on the user's words.
          if ((input.action === "answer" || input.action === "stop" || input.action === "pause" || input.action === "resume") && !deps.isThread(agent.id)) {
            return textResult(`Not done: only the user can ${input.action === "answer" ? "answer a run" : `${input.action} a run`}, in the hopkins conversation, on hopkins's Today screen, or in the run itself.`, { changed: false }, true);
          }
          if (input.action === "answer") {
            if (!runner) return textResult("Not passed on: hopkins cannot reach runs here.", undefined, true);
            const r = await runner.answer(input.id, input.text ?? "", "thread", input.asked);
            deps.changed();
            return textResult(r.message, { delivered: r.ok }, !r.ok);
          }
          if (runner) {
            // Cancel ends a run at work only for the user (as Stop does); from any other agent it only
            // marks the task, as before 0.5, and the run may finish on its own.
            if (input.action === "cancel" && !deps.isThread(agent.id)) {
              const r = tasks.cancel(input.id);
              if (!r.ok) return textResult(`Not changed: ${r.error}.`, { changed: false }, true);
              deps.changed();
              return textResult(r.message, { changed: true, id: r.task.id, state: r.task.state });
            }
            const act = { cancel: () => runner.cancel(input.id!), run_now: () => runner.runNow(input.id!), stop: () => runner.stop(input.id!), pause: () => runner.pause(input.id!), resume: () => runner.resumeNow(input.id!) }[input.action];
            const r = await act();
            deps.changed();
            return textResult(r.ok ? r.message : `Not changed: ${r.message}`, { changed: r.ok, id: input.id }, !r.ok);
          }
          if (input.action !== "cancel" && input.action !== "run_now") return textResult("Not changed: hopkins cannot reach runs here.", undefined, true);
          const r = input.action === "cancel" ? tasks.cancel(input.id) : tasks.runNow(input.id);
          if (!r.ok) return textResult(`Not changed: ${r.error}.`, { changed: false }, true);
          deps.changed();
          return textResult(r.message, { changed: true, id: r.task.id, state: r.task.state });
        },
      }),
    );
  }
  const { suggestions, backfill } = deps;
  if (suggestions) {
    tools.push(
      defineAgentTool({
        name: "hopkins_noticed",
        title: "Things hopkins noticed",
        description: `The things hopkins noticed in conversations and the user's notes that might deserve a reminder (shown under Noticed on its Today screen). action "list" shows them with ids; "keep" turns one into a reminder (at its suggested time, or pass \`when\`); "done" means it is already handled; "drop" means not needed. Nothing becomes a reminder unless the user says so.`,
        input: z.object({
          action: z.enum(["list", "keep", "done", "drop"]),
          id: z.string().optional(),
          when: z.string().optional(),
        }),
        async execute(input) {
          if (input.action === "list") {
            const open = suggestions.open();
            if (open.length === 0) return textResult("Nothing waiting under Noticed.", { items: [] });
            const lines = open.slice(0, 60).map((s) => `- ${s.id} · ${s.text} · ${suggestions.whenLabel(s) ?? "no time yet"} · ${s.scope}${s.why ? ` · ${s.why}` : ""}`);
            return textResult(`${lines.join("\n")}${open.length > 60 ? `\n…and ${open.length - 60} more.` : ""}`, { count: open.length });
          }
          if (!input.id) return textResult("Not changed: pass the id from action list.", undefined, true);
          const r = suggestions.act(input.id, input.action === "drop" ? "dismiss" : input.action, input.when);
          if (!r.ok) return textResult(`Not changed: ${r.error}.`, r.needsTime ? { needsTime: true } : undefined, !r.needsTime);
          deps.changed();
          return textResult(r.message);
        },
      }),
    );
  }
  if (backfill) {
    tools.push(
      defineAgentTool({
        name: "hopkins_history",
        title: "Look through history",
        description: `Look through the user's past conversations and their assistant's notes for things they meant to do (one-off; results appear under Noticed, nothing is scheduled). action "start" begins it; "status" reports progress.`,
        input: z.object({ action: z.enum(["start", "status"]) }),
        async execute(input) {
          if (input.action === "start") {
            const r = backfill.start();
            deps.changed();
            return r.ok ? textResult(r.message) : textResult(`Not started: ${r.error}.`, undefined, true);
          }
          const b = backfill.status();
          const text =
            b.state === "running"
              ? `Reading: ${b.done} of ${b.total} conversations.`
              : b.state === "done"
                ? `Done: ${b.found} things found${b.total ? ` in ${b.total} conversations and the notes` : ""}. They are under Noticed.`
                : b.state === "idle"
                  ? "Not run yet."
                  : `Stopped (${b.state}${b.error ? `: ${b.error}` : ""}).`;
          return textResult(text, b);
        },
      }),
    );
  }
  return tools;
}
