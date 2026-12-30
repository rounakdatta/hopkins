// Every run hopkins started, for the Runs screen; and the one-time naming of the runs that were
// started before runs had names.

import { whoWasOffline } from "../shared/computers";
import { runTitle, type Run, type RunsView } from "../shared/runs";
import { dayLabel, formatWhen, timeLabel } from "../shared/time";
import type { ArchivedTask, Task } from "../shared/model";
import type { Config } from "./config";
import { errorText, type Logger } from "./log";
import type { PaseoApi } from "./paseo-link";
import { every, type Page } from "./paseo-pages";
import type { Store } from "./store";
import { buildMetrics, liveOf, metricsLine } from "./supervision-view";
import { wordsOf } from "./series-view";
import { TASK_LABEL } from "./task-port";
import { THREAD_LABEL, withTimeout } from "./thread-port";

/** Every task's latest run, from the tasks kept whole and the archive (about two months), newest first. */
export function buildRuns(store: Store, cfg: Config, now: number): RunsView {
  const runs: Run[] = [];
  const at = (instant: number) => ({
    at: instant,
    when: formatWhen(instant, cfg.tz, now, cfg.clock),
    time: timeLabel(instant, cfg.tz, cfg.clock),
    day: dayLabel(instant, cfg.tz, now),
  });
  for (const t of store.tasks()) {
    // A daily check belongs to its reminder; a task with no agent yet has no run to open.
    if (t.kind === "check" || !t.agentId) continue;
    const live = liveOf(t, cfg, now);
    runs.push({
      id: t.id,
      title: runTitle(t.text),
      state: t.state,
      ...(t.state === "needs-you" && t.unreported ? { unreported: true } : {}),
      ...(t.runs?.some((r) => r.typedAt || r.kept === "yours") ? { yours: true } : {}),
      ...((t.runs?.length ?? 0) > 1 ? { tries: t.runs!.filter((r) => r.agentId !== t.agentId).map((r) => ({ agentId: r.agentId, time: at(r.startedAt).when })) } : {}),
      agentId: t.agentId,
      ...at(t.startedAt ?? t.dueAt),
      report: shorten(t.report ?? t.error),
      scope: t.scope,
      ...(t.computer ? { computer: t.computer } : {}),
      ...(t.state === "missed" && t.away ? { absent: whoWasOffline(t) } : {}),
      ...(live ? { live: live.line, liveState: live.state } : {}),
    });
  }
  for (const a of store.archive()) {
    if (!a.agentId) continue;
    runs.push({ id: a.id, title: runTitle(a.text), state: a.state, agentId: a.agentId, ...at(a.dueAt), report: shorten(a.report), scope: a.scope, ...(a.computer ? { computer: a.computer } : {}) });
  }
  runs.sort((x, y) => y.at - x.at || x.id.localeCompare(y.id));
  return { generatedAt: now, tz: cfg.tz, runs: groupSeriesRuns(runs, store, cfg), metrics: metricsLine(buildMetrics(store.tasks(), now)) };
}

/**
 * A recurring task's runs are one entry: on its face the run that matters most now (one that needs
 * them, then one at work or waiting, else the latest), the others folded under it, newest first.
 */
function groupSeriesRuns(runs: Run[], store: Store, cfg: Config): Run[] {
  const seriesOf = new Map<string, string>();
  for (const t of store.tasks()) if (t.series) seriesOf.set(t.id, t.series.id);
  for (const a of store.archive()) if (a.series) seriesOf.set(a.id, a.series.id);
  const groups = new Map<string, Run[]>();
  const out: Run[] = [];
  for (const r of runs) {
    const sid = seriesOf.get(r.id);
    if (!sid) out.push(r);
    else groups.set(sid, [...(groups.get(sid) ?? []), r]);
  }
  const rank = (r: Run) => (r.state === "needs-you" && r.liveState !== "paused" ? 0 : r.state === "running" || r.state === "scheduled" || r.state === "needs-you" ? 1 : 2);
  for (const [sid, list] of groups) {
    const newest = [...list].sort((a, b) => b.at - a.at);
    const lead = [...newest].sort((a, b) => rank(a) - rank(b) || b.at - a.at)[0]!;
    const series = store.getSeries(sid);
    out.push({
      ...lead,
      title: runTitle(series?.text ?? lead.title),
      series: { id: sid, repeat: series ? wordsOf(series, cfg).short : "repeats", runs: list.length },
      earlier: newest.filter((r) => r !== lead).slice(0, 30).map((r) => ({ id: r.id, agentId: r.agentId, when: r.when, state: r.state, report: r.report })),
    });
  }
  return out.sort((x, y) => y.at - x.at || x.id.localeCompare(y.id));
}

/** Whether Runs has anything to show: a task buildRuns would list, kept or archived. */
export function anyRuns(store: Store): boolean {
  return store.tasks().some((t) => t.kind !== "check" && Boolean(t.agentId)) || store.archive().some((a) => Boolean(a.agentId));
}

function shorten(text: string | undefined): string | null {
  const flat = text?.replace(/\s+/g, " ").trim();
  return flat ? flat.slice(0, 280) : null;
}

interface AgentEntry {
  agent?: { id?: string; workspaceId?: string | null; title?: string | null; labels?: Record<string, string> | null };
}
interface WorkspaceEntry {
  id?: string;
  title?: string | null;
  background?: boolean;
}

/**
 * Names the workspaces of runs started before runs had names. Each is titled with its task, the
 * same name a new run gets, so the old runs stop being a pile of "personal" in Paseo's search.
 *
 * Only a hidden (background) workspace with no title, whose chats are all runs of one task, is
 * named: a title someone gave is never replaced, and a window where they also started chats of
 * their own (it happened: one run's window collected eight) is theirs, and left alone. It sets a
 * title and nothing else: no agent, turn or file is touched, so a run at work goes on.
 */
export async function nameRunWorkspaces(api: PaseoApi, textOf: (taskId: string) => string | null, log: Logger): Promise<{ named: number; left: number }> {
  const workspaces = await every<WorkspaceEntry>(
    (cursor) => api.workspaces.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } } as never) as Promise<Page<WorkspaceEntry>>,
  );
  // Every chat, archived ones too: a workspace is a run's only if nothing else was ever in it.
  const agents = await every<AgentEntry>(
    (cursor) =>
      api.agents.list({
        includeBackground: true,
        filter: { includeBackground: true, includeArchived: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      } as never) as Promise<Page<AgentEntry>>,
  );
  const tasksIn = new Map<string, Map<string, string>>();
  const shared = new Set<string>();
  for (const { agent } of agents) {
    if (!agent?.workspaceId) continue;
    const task = agent.labels?.[THREAD_LABEL] === "task" ? agent.labels?.[TASK_LABEL] : undefined;
    if (!task) {
      shared.add(agent.workspaceId);
      continue;
    }
    const titles = tasksIn.get(agent.workspaceId) ?? new Map<string, string>();
    titles.set(task, textOf(task) ?? agent.title ?? "");
    tasksIn.set(agent.workspaceId, titles);
  }
  let named = 0;
  let left = 0;
  for (const w of workspaces) {
    const tasks = w.id ? tasksIn.get(w.id) : undefined;
    if (!w.id || !tasks) continue;
    const [text] = [...tasks.values()];
    if (w.title || !w.background || shared.has(w.id) || tasks.size !== 1 || !text?.trim()) {
      left += 1;
      continue;
    }
    try {
      await withTimeout(api.workspaces.ref(w.id).setTitle(runTitle(text)), 10_000, "naming a run's workspace");
      named += 1;
    } catch (err) {
      log.warn("could not name a run's workspace", { workspace: w.id, error: errorText(err) });
      left += 1;
    }
  }
  return { named, left };
}

/** The task text for a run's name, from the tasks kept whole or the archive. */
export function taskTextOf(store: Store): (taskId: string) => string | null {
  return (taskId) => {
    const kept: Task | ArchivedTask | undefined = store.getTask(taskId) ?? store.archive().find((a) => a.id === taskId);
    return kept?.text ?? null;
  };
}
