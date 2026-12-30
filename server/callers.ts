// Chats on other computers that use this hopkins (docs/design/computers.md). Each of those computers has a
// hopkins of its own that keeps nothing (helper.ts); this one listens to it over the way Computers keeps
// open, does what a chat there asks with the same tools as a chat here, and answers.
//
// Who asks is known from the way a call came by, never from what it says, and a computer gets no further
// than what is its own: the reminders set on it and the tasks that run on it (`from` in tools.ts). So
// whatever goes wrong on another computer, it can neither read what is kept for this one nor have
// anything done here.

import { randomUUID } from "node:crypto";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { CallEventSchema, MAX_ARG, MAX_ARGS, type Call, type ToolAnswer } from "../shared/calls";
import type { Computer } from "../shared/model";
import { callAnswerRpc, callsWatch } from "../shared/rpc";
import { DAY } from "../shared/time";
import { errorText, type Logger } from "./log";
import { runTool } from "./mcp-server";
import type { Subscription, There } from "./paseo-link";

/** The id hopkins has in every Paseo it is installed in. */
const PLUGIN = "hopkins";

/**
 * When a computer that does not take the line yet is asked again. Often it has only just started, and its
 * plugins come up some seconds after its Paseo: so every few seconds for the first minute. After that there
 * is no hopkins there, or it is not set to use this one.
 */
const AGAIN_MS = [1_000, 2_000, 3_000, 5_000, 5_000, 5_000, 5_000, 5_000, 10_000, 10_000, 10_000, 30_000];
/** Calls remembered per computer, so that one told twice (its line dropped before the answer) is done once. */
const REMEMBERED = 200;
/** What one computer may ask in a minute, and in a day. A chat makes a few; anything near this is a fault. */
const PER_MINUTE = 60;
const PER_DAY = 1_000;
/** The arguments that may be longer than MAX_ARG: hopkins has a length for these, and reads them in no time. */
const LONG = new Set(["text", "instructions"]);
/** What a chat says of itself is kept with each thing it sets, as a label. More than this is none. */
const LABEL = 200;
const FOLDER = 1_000;

/** Whose calls the tools do: the computer they came from, and the home folder there. */
export interface From {
  computer: Computer;
  home: string;
}

export interface CallersOptions {
  /** This Paseo's own id: how the other computer tells one listener from another. */
  self: () => string | null;
  /** The way to a computer, while it is open. */
  there: (id: string) => There | null;
  /** The tools as a chat on that computer has them. */
  tools: (from: From) => AgentToolDefinition[];
  /** The app has a run in view there. */
  onInView: (task: string, computer: Computer) => void;
  /** A computer began or stopped being heard. */
  onChange: () => void;
  now: () => number;
  log: Logger;
}

interface Line {
  computer: Computer;
  /** The name of what is remembered here (`answers`): a call told to another memory is not told to this one (relay.ts). */
  memory: string;
  open: { subscription: Subscription<unknown>; off: () => void } | null;
  /** The other end took it: its chats' calls come through. */
  live: boolean;
  tries: number;
  again?: ReturnType<typeof setTimeout>;
  /** The latest calls and their answers, oldest first. */
  answers: Map<string, Promise<ToolAnswer>>;
  /** When the calls it was allowed came, back to a day ago. */
  times: number[];
  /** It said something that could not be read, and that was noted. */
  garbled: boolean;
}

export class Callers {
  private readonly lines = new Map<string, Line>();

  constructor(private readonly options: CallersOptions) {}

  /** The computers whose chats may use this hopkins now: those are listened to, and no other. */
  serve(computers: readonly Computer[]): void {
    const wanted = new Map(computers.map((c) => [c.id, c]));
    for (const [id, line] of [...this.lines]) if (!wanted.has(id)) this.drop(id, line);
    for (const computer of wanted.values()) {
      let line = this.lines.get(computer.id);
      if (!line) this.lines.set(computer.id, (line = { computer, memory: randomUUID(), open: null, live: false, tries: 0, answers: new Map(), times: [], garbled: false }));
      line.computer = computer;
      if (!line.open && !line.again) this.listen(line);
    }
  }

  /** The way to a computer is open (again): whatever kept its hopkins from taking the line may be over. */
  reached(id: string): void {
    const line = this.lines.get(id);
    if (!line || line.open) return;
    clearTimeout(line.again);
    line.again = undefined;
    line.tries = 0;
    this.listen(line);
  }

  /** Its chats' calls come through now. */
  hears(id: string): boolean {
    return this.lines.get(id)?.live ?? false;
  }

  stop(): void {
    for (const [id, line] of [...this.lines]) this.drop(id, line);
  }

  private drop(id: string, line: Line): void {
    this.lines.delete(id);
    clearTimeout(line.again);
    this.hangUp(line);
  }

  private listen(line: Line): void {
    const there = this.options.there(line.computer.id);
    const by = this.options.self();
    if (!there || !by) return; // reached() or the next tick
    try {
      if (!there.daemon.observePluginRpc) throw new Error("this Paseo cannot follow another computer's plugin");
      const subscription = there.daemon.observePluginRpc(PLUGIN, callsWatch.name, { by, memory: line.memory });
      const lost = (err: unknown) => {
        if (line.open?.subscription === subscription) this.lost(line, err);
      };
      const open = { subscription, off: () => {} };
      line.open = open;
      open.off = subscription.subscribe({
        snapshot: () => undefined,
        update: (message) => {
          if (line.open?.subscription === subscription) this.hear(line, message);
        },
        error: lost,
      });
      subscription.ready.catch(lost);
    } catch (err) {
      this.lost(line, err);
    }
  }

  /** The line is gone, and this time not by a dropped connection (Paseo mends those by itself): asked again a little later. */
  private lost(line: Line, err: unknown): void {
    this.hangUp(line);
    const wait = AGAIN_MS[Math.min(line.tries, AGAIN_MS.length - 1)]!;
    // Said once: a computer whose hopkins is not set to use this one says no each time.
    if (line.tries++ === 0) this.options.log.info("another computer's chats cannot use this hopkins yet; asking again", { computer: line.computer.name, reason: errorText(err) });
    clearTimeout(line.again);
    line.again = setTimeout(() => {
      line.again = undefined;
      this.listen(line);
    }, wait);
    line.again.unref?.();
  }

  private hangUp(line: Line): void {
    const open = line.open;
    line.open = null;
    open?.off();
    void open?.subscription.release().catch(() => undefined);
    this.turn(line, false);
  }

  private turn(line: Line, live: boolean): void {
    if (line.live === live) return;
    line.live = live;
    this.options.onChange();
  }

  private hear(line: Line, message: unknown): void {
    const m = message as { type?: string; payload?: { event?: unknown; error?: unknown } } | null;
    if (m?.type === "plugin.rpc.closed") return this.lost(line, m.payload?.error ?? "it closed the line");
    if (m?.type !== "plugin.rpc.event") return;
    const event = CallEventSchema.safeParse(m.payload?.event);
    if (!event.success) {
      if (!line.garbled) this.options.log.warn("passed over something another computer's hopkins said", { computer: line.computer.name });
      line.garbled = true;
      return;
    }
    if (event.data.type === "ready") {
      line.tries = 0;
      if (!line.live) this.options.log.info("chats on another computer use this hopkins", { computer: line.computer.name });
      return this.turn(line, true);
    }
    if (event.data.type === "in-view") return this.options.onInView(event.data.task, line.computer);
    void this.take(line, event.data);
  }

  /** Does a call, unless it was done already, and sends its answer. */
  private async take(line: Line, call: Call): Promise<void> {
    let answer = line.answers.get(call.id);
    if (!answer) {
      answer = this.act(line, call).catch((err) => ({ text: `hopkins hit an error: ${errorText(err)}`, isError: true }));
      line.answers.set(call.id, answer);
      if (line.answers.size > REMEMBERED) line.answers.delete(line.answers.keys().next().value!);
    }
    const { text, isError } = await answer;
    try {
      // The way there may be a new one by now. With none, the call is told again once there is, and answered from memory.
      await this.options.there(line.computer.id)?.daemon.invokePluginRpc?.(PLUGIN, callAnswerRpc.name, { id: call.id, text, ...(isError ? { isError } : {}) });
    } catch (err) {
      this.options.log.warn("could not answer a chat on another computer yet", { computer: line.computer.name, tool: call.tool, error: errorText(err) });
    }
  }

  private async act(line: Line, call: Call): Promise<ToolAnswer> {
    const no = this.tooMany(line) ?? tooLong(call.args);
    if (no) return { text: `Not done: ${no}`, isError: true };
    const { computer } = line;
    const { id, title, workspaceId, cwd, provider } = call.agent;
    const agent = { id: id.slice(0, LABEL), title: title?.slice(0, LABEL) ?? null, workspaceId: workspaceId?.slice(0, LABEL) ?? null, cwd: cwd.slice(0, FOLDER), provider: provider.slice(0, LABEL) };
    this.options.log.info("a chat on another computer asks", { computer: computer.name, tool: call.tool });
    return runTool(this.options.tools({ computer, home: call.home.slice(0, FOLDER) }), call.tool, call.args, agent, this.options.there(computer.id)?.api ?? null, this.options.log);
  }

  /** Why a computer may ask nothing more for now, or null: then this call counts. */
  private tooMany(line: Line): string | null {
    const now = this.options.now();
    line.times = line.times.filter((t) => now - t < DAY);
    const lately = line.times.filter((t) => now - t < 60_000).length;
    if (lately >= PER_MINUTE) return "too many calls from this computer in the last minute. Wait a minute.";
    if (line.times.length >= PER_DAY) return `too many calls from this computer: ${PER_DAY.toLocaleString("en")} in a day is the most hopkins takes. Tell the user, and try again tomorrow.`;
    line.times.push(now);
    return null;
  }
}

/** Why the arguments of a call are not looked at any further, or null. Reading a text can take far longer than its length suggests. */
function tooLong(args: unknown): string | null {
  const size = (x: unknown) => (JSON.stringify(x) ?? "").length;
  if (size(args) > MAX_ARGS) return "that is too long to pass on. Shorten it.";
  const long = Object.entries(Object(args)).find(([name, value]) => !LONG.has(name) && size(value) > MAX_ARG);
  return long ? `${long[0].slice(0, 40)} is too long (at most ${MAX_ARG.toLocaleString("en")} characters).` : null;
}
