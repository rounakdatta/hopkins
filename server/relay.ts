// The calls of the chats on this computer, on their way to the hopkins on another one that keeps things
// (helper.ts). That one listens; a call is pushed to it, and its answer comes back by the call's id.
//
// The line can drop at any moment, so a call waits for a listener that is just coming back, and is told
// again to one that does. It keeps its id: the other end does each call once, however often it hears it
// (callers.ts), as long as it remembers it. One that has started again does not, so it is not told again.
// What a chat is told is never better than what is known: "nothing was set" only when nobody can have
// heard the call.

import { randomUUID } from "node:crypto";
import type { Call, CallEvent, ToolAnswer } from "../shared/calls";
import { errorText, type Logger } from "./log";

/** How long a call waits for somebody to hear it: a dropped line is back within seconds, a sleeping computer is not. */
const HEAR_MS = 10_000;
/** How long an answer may take once it was told. */
const ANSWER_MS = 45_000;

const NOT_HEARD =
  "Not done: the hopkins this computer uses is on another of the user's computers, which can't be reached right now. Nothing was set or changed. Tell them, and try again in a few minutes.";
const NO_ANSWER =
  'No answer yet from the hopkins this computer uses, on another of the user\'s computers: it may or may not have done this. Look first (hopkins_reminders, or hopkins_task with action "list") before trying again.';

/** The hopkins that listens: the computer it is on, the name of what it remembers of earlier calls, and the way to tell it one. */
export interface Listener {
  by: string;
  memory: string;
  push: (event: CallEvent) => Promise<void>;
}

interface Waiting {
  event: Call;
  /** Who was told it last: from then on it may have been done. Null: nobody can have heard it. */
  told: Listener | null;
  /** It arrived, and now has the time an answer may take. */
  arrived: boolean;
  timer?: ReturnType<typeof setTimeout>;
  done: (answer: ToolAnswer) => void;
}

export class Relay {
  private listener: Listener | null = null;
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly log: Logger,
    /** Somebody began or stopped listening. */
    private readonly onHeard: () => void = () => undefined,
    private readonly hearMs = HEAR_MS,
    private readonly answerMs = ANSWER_MS,
  ) {}

  /** Somebody listens now. */
  get heard(): boolean {
    return this.listener !== null;
  }

  /**
   * A hopkins listens from now on, and is told what still waits. The same one again (its line dropped, or
   * it started again) takes its own place; another one is refused while this one is there (null), so that
   * no call lands in two places. Returns how it lets go.
   */
  listen(me: Listener): (() => void) | null {
    if (this.listener && this.listener.by !== me.by) return null;
    this.listener = me;
    void me.push({ type: "ready" }).catch(() => undefined);
    for (const call of [...this.waiting.values()]) {
      // It has forgotten what it was told before: told once more, it could do the call a second time.
      if (call.told && call.told.memory !== me.memory) this.giveUp(call);
      else this.tell(call);
    }
    this.onHeard();
    return () => {
      if (this.listener !== me) return;
      this.listener = null;
      this.onHeard();
    };
  }

  /** Passes a chat's call on. Resolves with its answer, or with why there is none: it never rejects. */
  ask(tool: string, args: unknown, agent: Call["agent"], home: string): Promise<ToolAnswer> {
    return new Promise((done) => {
      const call: Waiting = { event: { type: "call", id: randomUUID(), tool, args, agent, home }, told: null, arrived: false, done };
      this.waiting.set(call.event.id, call);
      this.giveUpIn(call, this.hearMs);
      this.tell(call);
    });
  }

  /** The answer to a call; false when nobody waits for it any more. */
  answer(id: string, answer: ToolAnswer): boolean {
    const call = this.waiting.get(id);
    if (call) this.settle(call, answer);
    return call !== undefined;
  }

  /** The app has a run in view here. Only news: with nobody listening it is dropped. */
  inView(task: string): void {
    void this.listener?.push({ type: "in-view", task }).catch(() => undefined);
  }

  /** hopkins stops, or is no helper any more: whatever waits hears so at once. */
  stop(): void {
    this.listener = null;
    for (const call of [...this.waiting.values()]) this.giveUp(call);
  }

  private tell(call: Waiting): void {
    const { listener } = this;
    if (!listener) return;
    const before = call.told;
    call.told = listener; // as it leaves, not once Paseo has said so: from here on it may be done
    listener.push(call.event).then(
      () => {
        if (call.arrived || !this.waiting.has(call.event.id)) return;
        call.arrived = true;
        this.giveUpIn(call, this.answerMs);
      },
      (err) => {
        if (call.told === listener) call.told = before;
        this.log.warn("could not pass a chat's call on yet", { tool: call.event.tool, error: errorText(err) });
      },
    );
  }

  private giveUpIn(call: Waiting, ms: number): void {
    clearTimeout(call.timer);
    call.timer = setTimeout(() => this.giveUp(call), ms);
  }

  private giveUp(call: Waiting): void {
    this.settle(call, { text: call.told ? NO_ANSWER : NOT_HEARD, isError: true });
  }

  private settle(call: Waiting, answer: ToolAnswer): void {
    clearTimeout(call.timer);
    if (this.waiting.delete(call.event.id)) call.done(answer);
  }
}
