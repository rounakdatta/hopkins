// Wires the hopkins that keeps things (roles.ts) into the plugin host: settings, the
// agent tools, the app's RPCs, its own daemon connection and the scheduler. Nothing here
// may throw into Paseo: a throwing session-open hook would stop agents from opening.

import fs from "node:fs";
import path from "node:path";
import type { PluginSettingsState } from "@getpaseo/plugin/server";
import type { PlaceView } from "../shared/calls";
import type { Computer, TodayView } from "../shared/model";
import { actRpc, answerRpc, backfillRpc, checkinWatch, dayRpc, daysRpc, noticedRpc, placeWatch, recapsRpc, runFocusRpc, runsWatch, suggestionRpc, taskAnswerRpc, taskRpc, todayRpc, todayWatch } from "../shared/rpc";
import type { RunsView } from "../shared/runs";
import { card as checkinCard, CheckIns } from "./checkins";
import { localDateOf, zonedToInstant } from "../shared/time";
import { hopkinsSettings, settingsSchema, type HopkinsSettings } from "../shared/settings";
import { attachTools } from "./attach";
import { Backfill } from "./backfill";
import { Callers } from "./callers";
import { Computers } from "./computers";
import { billWords } from "./bill-view";
import { Bills } from "./bills";
import { resolveConfig, scopeFor, type Config } from "./config";
import { defaultDeliveryOptions, DeliveryQueue, isNight, type RecapSource } from "./delivery";
import { released, type Host } from "./host";
import { consoleLogger, errorText, type Logger } from "./log";
import { AnthropicLlm, patient, readCredentials, sleepFor } from "./llm";
import { Retries } from "./retry";
import { HopkinsMcpServer, THREAD_AGENT_MARKER } from "./mcp-server";
import { LiveNoticer, Suggestions } from "./noticing";
import { openThere, PaseoLink } from "./paseo-link";
import { openThings } from "./place";
import { Recaps } from "./recaps";
import { Reminders, systemClock, type Clock } from "./reminders";
import { Scheduler } from "./scheduler";
import { PaseoTaskPort, TASK_LABEL } from "./task-port";
import { TabCloser } from "./tab-closer";
import { TaskRunner, Tasks, type On, type PortFor } from "./tasks";
import { SeriesBook } from "./series";
import { fileSignals, hostProbe } from "./signals";
import { HostPrereqs } from "./prereqs";
import { Conditions } from "./conditions";
import { defaultDataDir, Store } from "./store";
import { PaseoThreadPort, paseoTimelineReader } from "./thread-port";
import { buildDay, buildDays, parseDate } from "./desk";
import { buildToday, noticedItems } from "./today";
import { liveOf } from "./supervision-view";
import { quote } from "./prompts";
import type { Task } from "../shared/model";
import { buildRuns, nameRunWorkspaces, taskTextOf } from "./runs";
import { createTools, type ToolDeps } from "./tools";

export interface StartOptions {
  dataDir?: string;
  log?: Logger;
  clock?: Clock;
  tickMs?: number;
  /** How often open views are looked at again for labels that move with the clock (tests make it short). */
  refreshMs?: number;
  /** How long after connecting the earlier runs' workspaces get their names, and the wait before another go (tests make them short). */
  nameRunsAfterMs?: number;
  nameRunsRetryMs?: number;
}

export function startHopkins(server: Host, options: StartOptions = {}): () => void {
  const log = options.log ?? consoleLogger;
  const clock = options.clock ?? systemClock;
  const dataDir = options.dataDir ?? defaultDataDir();

  const store = new Store(dataDir, log);
  store.load();

  let config: Config = resolveConfig(settingsSchema.parse({}), dataDir);
  const getConfig = () => config;

  const reminders = new Reminders(store, clock, getConfig);
  const link = new PaseoLink(log, () => onConnected());
  const port = new PaseoThreadPort(link, store, getConfig, log);
  const recaps = new Recaps(store, reminders, clock, getConfig);
  const recapSource: RecapSource = {
    enabled: (kind) => recaps.enabled(kind),
    compose: async (kind, now) => {
      const startOfToday = zonedToInstant({ ...localDateOf(now, config.tz), hour: 0, minute: 0 }, config.tz);
      const workedOn = kind === "evening" ? await port.recentTitles(startOfToday) : [];
      return recaps.compose(kind, now, workedOn);
    },
    markSent: (kind, date) => recaps.markSent(kind, date),
  };
  const queue = new DeliveryQueue(store, reminders, () => (link.connected ? port : null), clock, getConfig, log, defaultDeliveryOptions, recapSource, (ids) => bills.freshen(ids));
  // Tasks: "at 8pm, do X". They start from the scheduler's tick and report through the queue.
  const tasks = new Tasks(store, reminders, clock, getConfig);
  const taskPort = new PaseoTaskPort(link);
  // The other computers connected to this Paseo: a task can be set to run on one (docs/design/computers.md).
  const computers = new Computers({
    origin: () => (link.connected ? link.daemon : null),
    open: openThere,
    now: () => clock.now(),
    log,
    // Back in reach: what went on there meanwhile is read, and what waited for it starts at once.
    onReady: (id) => {
      runner.recover({ computer: { id, name: "" } });
      callers.reached(id);
      void scheduler.tick();
    },
    onChange: () => changed(),
    // What Paseo's hooks tell of a run here (below), a run there tells as it happens.
    onRunEvent: (id, agentId, event, provider) => {
      const on: On = { computer: { id, name: "" } };
      if (!runner.isTaskAgent(agentId, on)) return;
      if (event === "turn-started") return runner.onResumed(agentId, false);
      if (event === "permission-settled") return runner.onResumed(agentId, true);
      if (event === "turn-completed" && provider) runner.providerWorks(provider, on);
      runner.onTurnFinished(agentId, event === "turn-stopped");
    },
    onRename: (id, name) => {
      if (store.renameComputer(id, name)) store.save();
    },
  });
  /** The way to the computer a task runs on: hopkins's own connection, or the one to another computer. */
  const portFor: PortFor = (on) => (on.computer ? computers.port(on.computer.id) : link.connected ? taskPort : null);
  const runner = new TaskRunner(
    store,
    tasks,
    portFor,
    {
      report: (task, now, retryAt) => {
        // Quiet when healthy (a recurring task that asked for it): a done report that matches is kept
        // on its row and in Runs, and not told. Anything else is told as usual.
        if (retryAt === undefined && book.isQuiet(task)) {
          store.event("task-quiet", { id: task.id, series: task.series?.id });
          changed();
          return;
        }
        queue.enqueueTask(task, now, retryAt);
        changed();
      },
      // News about a run that is not an outcome (it stalled; a limit that lifts only in hours): it can wait out quiet hours.
      note: (text, now) => {
        queue.enqueueNote(text, now, { canWait: true });
        changed();
      },
    },
    clock,
    getConfig,
    log,
  );
  // Recurring tasks: each time one is due, an ordinary task of that time is made (the runner starts it).
  const book = new SeriesBook(store, tasks, reminders, clock, getConfig, log, undefined, (text, now) => {
    // A time it skipped is news that can wait out quiet hours (a run that needs them is told on its own).
    queue.enqueueNote(text, now, { canWait: true });
    changed();
  });
  runner.series = book;
  runner.absence = (id) => computers.absence(id);
  // A done task's runs close their tabs (archived: nothing is lost) once its report has reached the user.
  const closer = new TabCloser(store, portFor, clock, getConfig, log, (agentId) => runner.wasAtWork(agentId));
  // How runs are watched: their own records, the host's room, and what a task needs before it starts.
  runner.signals = fileSignals;
  runner.host = hostProbe;
  runner.prereqs = new HostPrereqs(dataDir, log, () => clock.now());
  // "Until": the daily checks behind reminders that stop by themselves (they run as tasks of kind "check").
  const conditions = new Conditions(
    store,
    reminders,
    tasks,
    (text, now) => {
      queue.enqueueNote(text, now);
      changed();
    },
    clock,
    getConfig,
    log,
  );
  runner.checks = conditions;
  // Bills: the user's feed says what is to pay and what is paid; each unpaid one is a reminder until then.
  const bills = new Bills(
    store,
    reminders,
    (text, now) => {
      queue.enqueueNote(text, now, { canWait: true });
      changed();
    },
    () => changed(),
    clock,
    getConfig,
    log,
  );
  const scheduler = new Scheduler(reminders, queue, clock, getConfig, log, recaps, {
    tick: (now) => {
      conditions.tick(now);
      // Before the runner, so a run whose time came is started in the same tick. Kept apart: a fault
      // here must never hold back one-off tasks or the runs at work.
      try {
        book.tick(now);
      } catch (err) {
        log.error("recurring tasks could not be advanced", { error: errorText(err) });
      }
      try {
        bills.tick(now);
      } catch (err) {
        log.error("bills could not be looked at", { error: errorText(err) });
      }
      // The way to a computer is open as long as hopkins has something to do there, or its chats use
      // this hopkins, and no longer.
      const callingFrom = served();
      callers.serve(callingFrom);
      computers.want([...runner.computersWithWork(now), ...callingFrom.map((c) => c.id)]);
      runner.tick(now);
      computers.follow(runner.runsElsewhere(now));
      digest(now);
      void closer.tick(now).catch((err) => log.warn("closing finished runs' tabs failed", { error: errorText(err) }));
    },
  });

  // While anything runs: a short note on each run every few hours (never at night). The clock
  // starts when the first run does, and stops when nothing runs.
  function digest(now: number): void {
    if (config.digestMs <= 0) return;
    const running = store.tasks().filter((t) => t.state === "running" && t.kind !== "check");
    if (running.length === 0) {
      // Only once, when the last run ends (a 0 already written is not a change: saving it every tick
      // rewrote the whole state file four times a minute).
      if (store.digestAt()) {
        store.setDigestAt(0);
        store.save();
      }
      return;
    }
    const last = store.digestAt() ?? 0;
    if (last === 0) {
      store.setDigestAt(now);
      store.save();
      return;
    }
    if (now - last < config.digestMs || isNight(config, now)) return;
    const waiting = store.tasks().filter((t) => t.state === "scheduled" && t.hold && t.kind !== "check");
    // A run's phase and commit subjects come from its own files: quoted, like every task's words, they stay data.
    const line = (t: Task) => {
      const live = liveOf(t, config, now);
      return `${quote(t.text)}${live?.line ? ` (${quote(live.line)})` : ""}`;
    };
    const text = [
      `Still at work: ${running.map(line).join("; ")}.`,
      ...(waiting.length ? [`Waiting: ${waiting.map(line).join("; ")}.`] : []),
    ].join(" ");
    store.setDigestAt(now);
    queue.enqueueNote(text, now, { canWait: true });
    changed();
  }

  // --- Noticing and backfill -----------------------------------------------------------

  const llm = new AnthropicLlm(() => ({ model: config.llmModel }), () => readCredentials(dataDir));
  // A failed task is tried again when that could work; the model weighs why it failed.
  // A busy model is waited out briefly; past that, a plain rule decides rather than holding the news.
  runner.retries = new Retries(patient(llm, [15_000, 30_000, 60_000], sleepFor), reminders, clock, getConfig, log);
  const suggestions = new Suggestions(store, reminders, clock, getConfig);
  const noticer = new LiveNoticer(store, suggestions, llm, () => paseoTimelineReader(link), clock, getConfig, log);
  const backfill = new Backfill(store, suggestions, llm, clock, getConfig, log, {
    onFinished: ({ conversations, found }) => {
      queue.enqueueNote(
        found > 0
          ? `hopkins looked through ${conversations} past conversations and your notes. ${found} things look still open; they're under Noticed on the Today screen, where you can keep, close or drop each.`
          : `hopkins looked through ${conversations} past conversations and your notes, and found nothing that still looks open.`,
        clock.now(),
      );
      changed();
    },
    onFailed: (reason) => {
      queue.enqueueNote(`hopkins couldn't finish looking through your past conversations: ${reason}. Ask any agent to look through your history again when you like.`, clock.now());
      changed();
    },
  });
  backfill.recover();

  // Dropping a file named `import-history` into hopkins's data folder runs the history import once,
  // as soon as a model key is available: a way to ask for it on a fresh install, before any app opens.
  const IMPORT_MARKER = path.join(dataDir, "import-history");
  const maybeImport = () => {
    if (!fs.existsSync(IMPORT_MARKER) || !llm.available || !link.connected) return;
    const r = backfill.start();
    if (r.ok || backfill.status().state === "running") {
      try {
        fs.rmSync(IMPORT_MARKER, { force: true });
      } catch (err) {
        log.warn("could not remove the import marker", { error: errorText(err) });
      }
      log.info("history import started from the marker");
    }
  };

  // --- Today view and live watchers ------------------------------------------------

  const watchers = new Set<(view: TodayView) => void>();
  // The Runs screen: every run, live.
  const runWatchers = new Set<(view: RunsView) => void>();
  // Smaller things, each sent only when it reads differently: a check-in card in the conversation, the
  // place of this hopkins among the user's computers.
  const followers = new Set<() => void>();
  const follow = async <T,>(look: () => T, { push, signal }: { push: (event: T) => Promise<void>; signal: AbortSignal }): Promise<void> => {
    let last: string | null = null;
    const send = () => {
      const now = look();
      const key = JSON.stringify(now);
      if (key === last) return;
      last = key;
      void push(now).catch(() => followers.delete(send));
    };
    followers.add(send);
    send();
    await released(signal);
    followers.delete(send);
  };
  const checkins = new CheckIns(store, clock);
  const problems = (): string[] => [
    ...(link.connected ? [] : [`Not connected to Paseo yet${link.lastError ? ` (${link.lastError})` : ""}.`]),
    ...(link.connected && !link.own ? ["Running on a fallback connection: a reminder may not buzz while an earlier one is unread."] : []),
    ...queue.problems(clock.now()),
    ...[bills.problem(clock.now())].filter((p) => p !== null),
    ...(config.paused ? ["Paused: reminders are held until you resume them in settings."] : []),
  ];
  const today = (): TodayView => ({
    ...buildToday(
      store,
      reminders,
      config,
      clock.now(),
      { running: scheduler.running, lastTickAt: scheduler.lastTickAt, connected: link.connected, problems: problems() },
      { suggestions, available: llm.available && config.noticing, backfill: backfill.status() },
      tasks,
      bills.feed,
    ),
    rev: store.revision(),
  });
  // A view goes out only when what it shows changed: not for its build time, nor for the scheduler's
  // last tick (the app shows neither). An open app then hears from hopkins when there is news, not
  // every 30 seconds; the 30-second look still catches labels that move with the clock ("in 5 min").
  const sameAs = (key: string | null, view: { generatedAt: number }, extra?: object) => key === JSON.stringify({ ...view, generatedAt: 0, ...extra });
  const keyOf = (view: { generatedAt: number }, extra?: object) => JSON.stringify({ ...view, generatedAt: 0, ...extra });
  // Changes that come together (a save, then the tick it sets off) go out as one: within this long.
  const NOTIFY_MS = 25;
  let todayKey: string | null = null;
  let runsKey: string | null = null;
  /** Sends the view to every open Today that has not seen it (`joining`, a new one, gets it either way). */
  const publishToday = (view: TodayView, joining?: (view: TodayView) => void) => {
    const quiet = { health: { ...view.health, lastTickAt: null } };
    if (!sameAs(todayKey, view, quiet)) {
      todayKey = keyOf(view, quiet);
      for (const push of watchers) push(view);
    } else joining?.(view);
  };
  let notifyTimer: ReturnType<typeof setTimeout> | null = null;
  const notifyWatchers = () => {
    if (notifyTimer || watchers.size + runWatchers.size + followers.size === 0) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      if (watchers.size > 0) publishToday(today());
      else todayKey = null;
      if (runWatchers.size > 0) {
        const view = buildRuns(store, config, clock.now());
        if (!sameAs(runsKey, view)) {
          runsKey = keyOf(view);
          for (const push of runWatchers) push(view);
        }
      } else runsKey = null;
      for (const send of followers) send();
    }, NOTIFY_MS);
  };
  const changed = () => {
    void scheduler.tick().then(notifyWatchers);
    notifyWatchers();
  };
  // Every saved change reaches open screens, whichever path made it: a task starting or being
  // answered, a reminder going out, a message being read. One state, one way out to every view.
  const unsubscribeStore = store.onChange(notifyWatchers);

  // --- Settings ------------------------------------------------------------------

  const applySettings = (state: PluginSettingsState<typeof settingsSchema>) => {
    if (state.status === "ready") {
      config = resolveConfig(state.values as HopkinsSettings, dataDir);
    } else {
      log.warn("settings are invalid; keeping the previous ones", { error: state.error });
    }
  };
  const settings = server.registerSettings(hopkinsSettings);
  // The scheduler starts only once the user's settings are known (zone, paused), or after 5 s at worst.
  const settingsReady = Promise.race([
    settings
      .read()
      .then((state) => applySettings(state))
      .catch((err) => log.warn("could not read settings", { error: errorText(err) })),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref?.()),
  ]);
  const unsubscribeSettings = settings.subscribe((state) => {
    applySettings(state);
    changed();
  });

  // --- Connection ----------------------------------------------------------------

  let threadChecked = false;
  function onConnected(): void {
    if (!threadChecked) {
      threadChecked = true;
      // Create the hopkins conversation up front, so it is there before the first reminder.
      void port
        .ensureThread()
        .then(() => notifyWatchers())
        .catch((err) => {
          threadChecked = false;
          log.warn("could not set up the hopkins conversation yet", { error: errorText(err) });
        });
    }
    // Pick up any task run that was under way when hopkins (or its connection) went away.
    runner.recover();
    computers.start();
    changed();
    nameOldRuns();
  }

  // Runs started before runs had names sit in workspaces called after their folder ("personal").
  // Once per start, a minute in (out of the way of everything a start does), each gets its task's
  // name. Only untitled run workspaces are touched, and only their title. A busy daemon that does
  // not answer gets two more goes, ten minutes apart.
  let naming: "idle" | "waiting" | "done" = "idle";
  let namingTries = 0;
  function nameOldRuns(delay = options.nameRunsAfterMs ?? 60_000): void {
    if (naming !== "idle") return;
    naming = "waiting";
    const timer = setTimeout(() => {
      const api = link.api;
      if (stopped || !api) {
        naming = "idle";
        return;
      }
      namingTries += 1;
      void nameRunWorkspaces(api, taskTextOf(store), log)
        .then(({ named, left }) => {
          naming = "done";
          if (named > 0) log.info("named the workspaces of earlier runs", { named, left });
        })
        .catch((err) => {
          naming = "idle";
          log.warn("could not name the workspaces of earlier runs", { error: errorText(err), tries: namingTries });
          if (namingTries < 3) nameOldRuns(options.nameRunsRetryMs ?? 600_000);
        });
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  }

  // --- Agent tools -----------------------------------------------------------------

  const shared: ToolDeps = {
    reminders,
    tasks,
    series: book,
    runner,
    computers,
    checkins,
    billOf: (r) => billWords(store, r, config, clock.now()),
    config: getConfig,
    clock,
    isThread: () => false,
    changed,
  };
  const tools = createTools({ ...shared, recaps, suggestions, backfill, conditions, isThread: (agentId) => agentId === store.threadAgentId() });
  port.toolNames = tools.map((t) => t.name);
  const mcp = new HopkinsMcpServer(tools, log, () => link.api, dataDir, () => store.threadAgentId(), () => port.refusal());
  const mcpReady = mcp
    .start()
    .then(() => {
      log.info("tools ready", { port: mcp.port });
      return true;
    })
    .catch((err) => {
      log.error("could not start the tools server", { error: errorText(err) });
      return false;
    });
  port.threadMcpServer = async () => ((await mcpReady) ? mcp.configFor(THREAD_AGENT_MARKER) : null);

  attachTools(server, mcp, log, (paseo) => link.adopt(paseo));

  // The chats on other computers that use this hopkins (docs/design/computers.md), as far as the settings
  // name their computer. They have the same tools, narrowed to what is their computer's own.
  const served = (): Computer[] =>
    config.chatsFrom.flatMap((asked) => {
      const found = computers.find(asked);
      return found.ok && found.computer ? [found.computer] : [];
    });
  const callers = new Callers({
    self: () => computers.self(),
    there: (id) => computers.there(id),
    tools: (from) => createTools({ ...shared, from }),
    onInView: (task, on) => {
      if (store.getTask(task)?.computer?.id === on.id) closer.noteFocus(task);
    },
    onChange: notifyWatchers,
    now: () => clock.now(),
    log,
  });
  const place = (): PlaceView => {
    const names = new Set(served().map((c) => c.id));
    return {
      helper: false,
      heard: false,
      open: openThings({ reminders: store.reminders(), tasks: store.tasks(), series: store.series() }),
      computers: computers.list().map((c) => ({ ...c, served: names.has(c.id), listening: callers.hears(c.id) && computers.there(c.id) !== null })),
    };
  };

  // A task's run is working again, from now: it started a turn (the user answered it there), or the
  // user settled its permission prompt (that carries on in the same turn, so no turn starts).
  const resumed = (retell: boolean) => async ({ agent }: { agent: { id: string } }) => {
    try {
      if (runner.isTaskAgent(agent.id)) runner.onResumed(agent.id, retell);
    } catch (err) {
      log.warn("could not note a resumed run", { error: errorText(err) });
    }
  };
  server.addHook("agent.turn.before", resumed(false));
  // A second permission prompt reads the same as the first, yet it is news: tell it again.
  server.addHook("agent.permission.after", resumed(true));

  // A conversation finished a turn: note it, so noticing reads it once it settles.
  server.addHook("agent.turn.after", async ({ agent, outcome }) => {
    try {
      // A finished turn elsewhere proves its provider's sign-in works: a run waiting on it can go on.
      // Not hopkins's own conversation: its turn is often the one telling them the sign-in expired.
      if (outcome.kind === "completed" && agent.id !== store.threadAgentId()) runner.providerWorks(agent.provider);
      // A task's run finished a turn (the user answered it there): its outcome may have changed.
      if (runner.isTaskAgent(agent.id)) {
        runner.onTurnFinished(agent.id, outcome.kind === "canceled");
        return;
      }
      // A run (even an old one whose task is no longer kept) is hopkins's own work, not a conversation to notice in.
      if (outcome.kind === "canceled" || agent.parentAgentId || agent.background || agent.metadata?.[TASK_LABEL] !== undefined || agent.id === store.threadAgentId()) return;
      noticer.touch(agent.id, scopeFor(agent.cwd, config.workRoots));
    } catch (err) {
      log.warn("could not note a finished turn", { error: errorText(err) });
    }
  });

  // --- App RPCs ------------------------------------------------------------------------

  server.handle(todayRpc, async (_input, context) => {
    link.adopt(context.paseo);
    return today();
  });

  server.handle(daysRpc, async (input, context) => {
    link.adopt(context.paseo);
    const from = parseDate(input.from);
    if (!from) throw new Error(`not a date: ${input.from}`);
    return buildDays(store, reminders, config, clock.now(), backfill.status(), from, input.days);
  });

  server.handle(dayRpc, async (input, context) => {
    link.adopt(context.paseo);
    const date = parseDate(input.date);
    if (!date) throw new Error(`not a date: ${input.date}`);
    return buildDay(store, reminders, config, clock.now(), date);
  });

  server.handle(actRpc, async (input, context) => {
    link.adopt(context.paseo);
    const result =
      input.action === "snooze"
        ? reminders.change(input.id, { when: input.until?.trim() || "in 1h" })
        : input.action === "drop" && store.get(input.id)?.repeat && store.billOf(input.id)
          ? reminders.change(input.id, { repeat: null }) // "Stop repeating" on a bill: it is still to pay
          : reminders.close(input.id, input.action === "done" ? "done" : "dropped");
    if (!result.ok) return { ok: false, message: result.error };
    changed();
    return { ok: true, message: result.confirmation };
  });

  server.handle(taskRpc, async (input, context) => {
    link.adopt(context.paseo);
    // A recurring task's own row: pause, resume, stop repeating, or an extra run now.
    if (input.id.startsWith("s_")) {
      const r =
        input.action === "pause" ? book.pause(input.id) : input.action === "resume" ? book.resume(input.id) : input.action === "run-now" ? book.runNow(input.id) : input.action === "cancel" || input.action === "stop" ? book.cancel(input.id) : null;
      if (!r) return { ok: false, message: "That does not apply to a recurring task." };
      if (r.ok) {
        changed();
        return { ok: true, message: r.message };
      }
      return { ok: false, message: r.error };
    }
    const act = {
      cancel: () => runner.cancel(input.id),
      "run-now": () => runner.runNow(input.id),
      stop: () => runner.stop(input.id),
      pause: () => runner.pause(input.id),
      resume: () => runner.resumeNow(input.id),
      nudge: () => runner.nudge(input.id),
    }[input.action];
    const result = await act();
    changed();
    return result;
  });

  // An answer typed on Today: passed into the run as their own message.
  server.handle(taskAnswerRpc, async (input, context) => {
    link.adopt(context.paseo);
    const result = await runner.answer(input.id, input.text, "today", input.asked);
    changed();
    return result;
  });

  server.handle(recapsRpc, async (input, context) => {
    link.adopt(context.paseo);
    const result = recaps.set(input);
    if (!result.ok) return { ok: false, message: result.error };
    changed();
    return { ok: true, message: result.confirmation };
  });

  server.handle(noticedRpc, async (_input, context) => {
    link.adopt(context.paseo);
    return { items: noticedItems({ suggestions, available: llm.available && config.noticing, backfill: backfill.status() }) };
  });

  server.handle(suggestionRpc, async (input, context) => {
    link.adopt(context.paseo);
    const result = suggestions.act(input.id, input.action, input.when);
    if (!result.ok) return { ok: false, message: result.error, ...(result.needsTime ? { needsTime: true } : {}) };
    changed();
    return { ok: true, message: result.message };
  });

  server.handle(answerRpc, async (input, context) => {
    link.adopt(context.paseo);
    const result = checkins.answer(input.id, input.value, {
      via: input.via,
      ...(input.occurrence !== undefined ? { occurrence: input.occurrence } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
    if (!result.ok) return { ok: false, message: result.error };
    changed();
    return { ok: true, message: result.confirmation };
  });

  server.handle(checkinWatch, async (input, context) => {
    link.adopt(context.paseo);
    await follow(() => checkinCard(store.get(input.id), input.occurrence, clock.now()), context);
  });

  server.handle(backfillRpc, async (input, context) => {
    link.adopt(context.paseo);
    if (input.action === "cancel") {
      backfill.cancel();
      return { ok: true, message: "Stopping." };
    }
    const result = backfill.start();
    notifyWatchers();
    return result.ok ? { ok: true, message: result.message } : { ok: false, message: result.error };
  });

  // What the app has in view: a run of this task is not closed under someone reading it.
  server.handle(runFocusRpc, async (input, context) => {
    link.adopt(context.paseo);
    if (input.task) closer.noteFocus(input.task);
    return { ok: true };
  });

  server.handle(placeWatch, async (_input, context) => {
    link.adopt(context.paseo);
    await follow(place, context);
  });

  server.handle(runsWatch, async (_input, context) => {
    link.adopt(context.paseo);
    const push = (view: RunsView) => {
      void context.push(view).catch(() => runWatchers.delete(push));
    };
    runWatchers.add(push);
    const view = buildRuns(store, config, clock.now());
    if (sameAs(runsKey, view)) push(view);
    else {
      runsKey = keyOf(view);
      for (const each of runWatchers) each(view);
    }
    await released(context.signal);
    runWatchers.delete(push);
  });

  server.handle(todayWatch, async (_input, context) => {
    link.adopt(context.paseo);
    const push = (view: TodayView) => {
      void context.push(view).catch(() => watchers.delete(push));
    };
    watchers.add(push);
    publishToday(today(), push);
    // The subscription lives as long as this promise is pending: settle it only when the app lets go.
    await released(context.signal);
    watchers.delete(push);
  });

  // --- Start ----------------------------------------------------------------------------

  queue.recover();
  link.start();
  let stopped = false;
  void settingsReady.then(() => {
    if (!stopped) scheduler.start(options.tickMs ?? 15_000);
  });
  const refresh = setInterval(() => {
    notifyWatchers();
    maybeImport();
    void noticer
      .maybeRun()
      .then(notifyWatchers)
      .catch((err) => log.warn("noticing failed", { error: errorText(err) }));
  }, options.refreshMs ?? 30_000);
  (refresh as { unref?: () => void }).unref?.();
  log.info("started", { reminders: store.reminders().length });

  return () => {
    stopped = true;
    scheduler.stop();
    bills.stop();
    mcp.stop();
    callers.stop();
    computers.stop();
    clearInterval(refresh);
    if (notifyTimer) clearTimeout(notifyTimer);
    unsubscribeStore();
    unsubscribeSettings();
    watchers.clear();
    runWatchers.clear();
    void link.stop();
    try {
      store.save();
    } catch (err) {
      log.error("final save failed", { error: errorText(err) });
    }
    store.close();
  };
}
