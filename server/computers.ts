// The other computers connected to this Paseo. A task may name one of them: its runs are then
// ordinary conversations there, in that computer's folders and with its sign-ins, while the brief, the
// schedule and the outcome stay here. One hopkins, any number of computers, nothing installed on them.
//
// Paseo already holds a connection to each and carries other clients over it, so hopkins opens a
// second client per computer it has work on, over its own connection. No address and no password
// come by here: a computer is its Paseo id, which stays the same when its machine or address changes.
//
// What the runs here tell through Paseo's hooks (a turn began, ended or was stopped, a permission was
// given) the runs there tell as events of their conversations, which are followed from here.
//
// See docs/design/computers.md.

import type { Computer } from "../shared/model";
import { plainName } from "../shared/computers";
import { errorText, type Logger } from "./log";
import type { DaemonLike, HostDirectory, HostSummary, Subscription, There } from "./paseo-link";
import type { Result } from "./reminders";
import { folderOn, PaseoTaskPort } from "./task-port";
import type { TaskPort } from "./tasks";

/** Something that happened in a run on another computer, as Paseo's hooks tell it for a run here. */
export type RunEvent = "turn-started" | "turn-completed" | "turn-failed" | "turn-stopped" | "permission-settled";

export interface ComputersOptions {
  /** hopkins's own connection, or null until it is up. */
  origin: () => DaemonLike | null;
  /** Opens a client for another computer over it (not connected yet); null when this Paseo has no such thing. */
  open: (origin: DaemonLike, id: string) => There | null;
  now: () => number;
  log: Logger;
  /** A computer can be reached (again): whatever waited for it, or went on there meanwhile, is looked at. */
  onReady: (id: string) => void;
  /** Something about the computers changed: views and waiting tasks look again. */
  onChange: () => void;
  /** Something happened in a run that is followed (see follow). */
  onRunEvent: (id: string, agentId: string, event: RunEvent, provider: string | null) => void;
  /** Paseo calls a computer something else now. */
  onRename?: (id: string, name: string) => void;
}

/** A computer that cannot be reached: since when, and whether it is no longer connected to this Paseo at all. */
export interface Absence {
  since: number;
  gone: boolean;
}

/** A computer as hopkins shows it. */
export interface ComputerView extends Computer {
  online: boolean;
}

interface Link extends There {
  up: boolean;
  port: TaskPort;
  /** The runs whose events are followed, and the subscription that brings them. */
  followed: string;
  events: Subscription<unknown> | null;
  off: () => void;
}

/** How long a question to a computer waits for the way there to open. */
const OPEN_MS = 15_000;

export class Computers {
  private directory: HostDirectory | null = null;
  private watching: { origin: DaemonLike; release: () => void } | null = null;
  private readonly links = new Map<string, Link>();
  /** Computers with work: the way to them stays open. */
  private wanted = new Set<string>();
  /** Computers a question is being asked of right now, by how many. */
  private readonly asking = new Map<string, number>();
  /** Since when each wanted computer cannot be reached. */
  private readonly downSince = new Map<string, number>();
  /** Runs to follow, by computer. */
  private runs = new Map<string, string[]>();
  private readonly waiters = new Set<() => void>();
  /** The connection of a Paseo that has no such thing as other computers: not asked again. */
  private without: DaemonLike | null = null;
  /** Whether it was said already that Paseo stopped telling (said once, until it tells again). */
  private warned = false;
  private stopped = false;

  constructor(private readonly options: ComputersOptions) {}

  /** hopkins's own connection is up: from here on Paseo says which computers are connected to it. */
  start(): void {
    const origin = this.options.origin();
    if (this.stopped || !origin?.observeHosts || this.watching?.origin === origin || this.without === origin) return;
    this.watching?.release();
    try {
      const subscription = origin.observeHosts();
      const off = subscription.subscribe({
        snapshot: (directory) => this.read(directory),
        update: (message) => {
          const directory = (message as { payload?: { directory?: HostDirectory } } | null)?.payload?.directory;
          if (directory) this.read(directory);
        },
        error: (err) => {
          if (!this.warned) this.options.log.warn("Paseo stopped saying which computers are connected; asking again", { error: errorText(err) });
          this.warned = true;
          this.watching = null;
        },
      });
      this.watching = {
        origin,
        release: () => {
          off();
          void subscription.release().catch(() => undefined);
        },
      };
      void subscription.ready.catch(() => undefined);
    } catch (err) {
      // A Paseo without connected computers: hopkins has its own one, and says so when asked for another.
      this.without = origin;
      this.options.log.info("this Paseo has no other computers to run tasks on", { reason: errorText(err) });
    }
  }

  stop(): void {
    this.stopped = true;
    this.watching?.release();
    this.watching = null;
    for (const [id, link] of [...this.links]) this.close(id, link);
    this.wake();
  }

  // --- what there is ----------------------------------------------------------------------------

  /** Whether this Paseo can have other computers at all. */
  get available(): boolean {
    return this.directory !== null;
  }

  /** The other computers connected to this Paseo, by name. */
  list(): ComputerView[] {
    return this.hosts()
      .map((h) => ({ id: h.serverId!, name: plainName(h.label, h.serverId!), online: h.status === "online" }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  /**
   * The computer someone named: by the name Paseo shows (any case) or its id. `null` is hopkins's own
   * one, which needs no naming but may be ("here", or its own name).
   */
  find(asked: string): Result<{ computer: Computer | null }> {
    const name = asked.trim();
    const self = this.directory?.self;
    const same = (a: string | null | undefined) => Boolean(a) && a!.trim().toLowerCase() === name.toLowerCase();
    if (!name || /^(here|this|this (one|computer))$/i.test(name) || same(self?.serverId) || same(self?.label)) return { ok: true, computer: null };
    const all = this.list();
    const found = all.filter((c) => same(c.id) || same(c.name));
    if (found.length === 1) return { ok: true, computer: { id: found[0]!.id, name: found[0]!.name } };
    if (found.length > 1) return { ok: false, error: `${found.length} computers are called ${name}: pass the id of the one you mean (${found.map((c) => c.id).join(", ")})` };
    if (!this.available) return { ok: false, error: "this Paseo has no other computers connected (or is too old for it), so hopkins can only work on its own one: leave computer out" };
    return { ok: false, error: all.length ? `no computer called ${name} is connected to this Paseo. There ${all.length === 1 ? "is" : "are"}: ${all.map((c) => c.name).join(", ")}` : `no computer called ${name}: none is connected to this Paseo besides this one` };
  }

  /** online; offline (Paseo cannot reach it now); gone (it is not connected to this Paseo any more). */
  state(id: string): "online" | "offline" | "gone" {
    if (!this.directory) return "offline";
    const host = this.host(id);
    return !host ? "gone" : host.status === "online" ? "online" : "offline";
  }

  /** This Paseo's own id, once it has said so. */
  self(): string | null {
    return this.directory?.self.serverId ?? null;
  }

  private hosts(): HostSummary[] {
    const self = this.directory?.self.serverId;
    return (this.directory?.hosts ?? []).filter((h) => h.serverId && h.serverId !== self && h.status !== "disabled" && h.enabled !== false);
  }

  private host(id: string): HostSummary | undefined {
    return this.hosts().find((h) => h.serverId === id);
  }

  private nameOf(id: string): string {
    return plainName(this.host(id)?.label, id);
  }

  // --- the way there ----------------------------------------------------------------------------

  /** The way to a computer's runs, or null while it cannot be reached. */
  port(id: string): TaskPort | null {
    const link = this.links.get(id);
    return link?.up ? link.port : null;
  }

  /** The way itself, for more than its runs (callers.ts); null while it is not open. */
  there(id: string): There | null {
    const link = this.links.get(id);
    return link?.up ? link : null;
  }

  /** Since when it cannot be reached; null when it can. */
  absence(id: string): Absence | null {
    if (this.links.get(id)?.up) return null;
    const since = this.downSince.get(id) ?? this.options.now();
    this.downSince.set(id, since);
    return { since, gone: this.state(id) === "gone" };
  }

  /** The computers with work now: the way to these is kept open, to any other it is closed. */
  want(ids: Iterable<string>): void {
    this.wanted = new Set(ids);
    // Paseo stopped telling (an error, or hopkins's own connection changed): ask again.
    if (this.wanted.size > 0 && !this.watching) this.start();
    this.settle();
  }

  /** The runs to follow, by computer: what happens in them comes to onRunEvent as it happens. */
  follow(runs: Map<string, string[]>): void {
    this.runs = runs;
    for (const [id, link] of this.links) this.listen(id, link);
  }

  private read(directory: HostDirectory): void {
    if (this.stopped) return;
    this.warned = false;
    const before = new Map(this.list().map((c) => [c.id, c.name]));
    this.directory = directory;
    for (const c of this.list()) if (before.get(c.id) !== c.name) this.options.onRename?.(c.id, c.name);
    this.settle();
    this.wake();
    this.options.onChange();
  }

  /** Opens what is needed and can be reached, hurries what dropped, and closes what nothing needs any more. */
  private settle(): void {
    if (this.stopped) return;
    const needed = new Set([...this.wanted, ...this.asking.keys()]);
    for (const [id, link] of [...this.links]) if (!needed.has(id)) this.close(id, link);
    for (const id of [...this.downSince.keys()]) if (!needed.has(id)) this.downSince.delete(id);
    for (const id of needed) {
      const link = this.links.get(id);
      if (link?.up) continue;
      this.absence(id);
      // Paseo says when it is online: until then there is nothing to try.
      if (this.host(id)?.status !== "online") continue;
      if (link) link.daemon.ensureConnected?.();
      else this.open(id);
    }
  }

  private open(id: string): void {
    const origin = this.options.origin();
    if (!origin) return;
    let there: There | null = null;
    try {
      there = this.options.open(origin, id);
    } catch (err) {
      this.options.log.warn("could not open the way to another computer", { computer: this.nameOf(id), error: errorText(err) });
    }
    if (!there) return;
    const link: Link = { ...there, up: false, port: new PaseoTaskPort(there), followed: "", events: null, off: () => {} };
    this.links.set(id, link);
    link.off = there.daemon.subscribeConnectionStatus((state) => this.moved(id, link, state.status === "connected"));
    void there.daemon.connect?.().catch((err) => this.options.log.warn("could not connect to another computer yet", { computer: this.nameOf(id), error: errorText(err) }));
  }

  private close(id: string, link: Link): void {
    this.links.delete(id);
    link.up = false;
    link.off();
    void link.events?.release().catch(() => undefined);
    void link.daemon.close?.().catch(() => undefined);
  }

  /** The way to a computer opened or closed. */
  private moved(id: string, link: Link, up: boolean): void {
    if (this.stopped || this.links.get(id) !== link || link.up === up) return;
    link.up = up;
    if (up) {
      this.downSince.delete(id);
      this.options.log.info("connected to another computer", { computer: this.nameOf(id) });
      this.listen(id, link);
      this.wake();
      this.options.onReady(id);
    } else {
      this.downSince.set(id, this.options.now());
      this.options.log.info("another computer cannot be reached now", { computer: this.nameOf(id) });
    }
    this.options.onChange();
  }

  /** Follows the runs asked for on this computer (the client brings the subscription back by itself after a drop). */
  private listen(id: string, link: Link): void {
    const agents = [...new Set(this.runs.get(id) ?? [])].sort();
    const key = agents.join(",");
    if (!link.up || !link.daemon.observeTimeline || link.followed === key) return;
    link.followed = key;
    void link.events?.release().catch(() => undefined);
    link.events = null;
    if (agents.length === 0) return;
    try {
      const events = link.daemon.observeTimeline(agents);
      link.events = events;
      const lost = (err: unknown) => {
        if (link.events !== events) return;
        // The next tick asks for them again; until then the runs are looked at every minute as ever.
        link.events = null;
        link.followed = "";
        this.options.log.warn("could not follow the runs on another computer for now", { computer: this.nameOf(id), error: errorText(err) });
      };
      events.subscribe({
        snapshot: () => undefined,
        update: (message) => {
          if (link.events !== events) return;
          const seen = runEventOf(message);
          if (seen) this.options.onRunEvent(id, seen.agentId, seen.event, seen.provider);
        },
        error: lost,
      });
      void events.ready.catch(lost);
    } catch (err) {
      link.followed = "";
      this.options.log.warn("could not follow the runs on another computer for now", { computer: this.nameOf(id), error: errorText(err) });
    }
  }

  // --- asking one something -----------------------------------------------------------------------

  /** Asks a computer something, opening the way to it first when there is none. Throws, in words for the user, when it cannot be reached. */
  async ask<T>(computer: Computer, question: (there: There) => Promise<T>): Promise<T> {
    this.asking.set(computer.id, (this.asking.get(computer.id) ?? 0) + 1);
    try {
      this.settle();
      const link = await this.opened(computer);
      return await question(link);
    } finally {
      const left = (this.asking.get(computer.id) ?? 1) - 1;
      if (left > 0) this.asking.set(computer.id, left);
      // Closed at the next want(), unless it has work by then: a task made after this question keeps the way open.
      else this.asking.delete(computer.id);
    }
  }

  private async opened(computer: Computer): Promise<Link> {
    const until = Date.now() + OPEN_MS;
    for (;;) {
      const link = this.links.get(computer.id);
      if (link?.up) return link;
      const state = this.state(computer.id);
      if (this.stopped || state !== "online" || Date.now() >= until) {
        throw new OutOfReach(state === "gone" ? `${computer.name} is not connected to this Paseo any more` : `${computer.name} cannot be reached right now`);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(1, until - Date.now()));
        this.waiters.add(done);
      });
    }
  }

  private wake(): void {
    for (const done of [...this.waiters]) done();
  }

  /**
   * The folder a task works in on that computer, as a whole path. Throws with why not when it is not
   * there. While the computer is offline nobody can tell: it is kept as asked, and looked for when the
   * run starts (`seen` false).
   */
  async folder(computer: Computer, asked: string): Promise<{ folder: string; seen: boolean }> {
    try {
      return { folder: await this.ask(computer, ({ daemon }) => folderOn(daemon, asked, computer.name)), seen: true };
    } catch (err) {
      if (err instanceof OutOfReach) return { folder: asked.trim(), seen: false };
      throw err;
    }
  }
}

/** Nobody could be asked: the computer is offline, or did not answer in time. */
export class OutOfReach extends Error {}

const RUN_EVENTS: Record<string, RunEvent> = {
  turn_started: "turn-started",
  turn_completed: "turn-completed",
  turn_failed: "turn-failed",
  turn_canceled: "turn-stopped",
  permission_resolved: "permission-settled",
};

/** What a message about a followed conversation means for its run; null for everything else in it (words, tool calls). */
export function runEventOf(message: unknown): { agentId: string; event: RunEvent; provider: string | null } | null {
  const m = message as { type?: string; payload?: { agentId?: string; event?: { type?: string; provider?: string } } } | null;
  if (m?.type !== "agent_stream" || !m.payload?.agentId) return null;
  const event = RUN_EVENTS[m.payload.event?.type ?? ""];
  return event ? { agentId: m.payload.agentId, event, provider: m.payload.event?.provider ?? null } : null;
}
