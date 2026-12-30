// What two hopkinses say to each other when the chats on one computer use the hopkins on another one
// (docs/design/computers.md). The one that keeps things listens to the other (`callsWatch` in rpc.ts).
// What it hears is one of these, and it answers each call (`callAnswerRpc`).
//
// The two may be of different releases, so kinds are only ever added, and the listening end passes
// over what it does not know.

import { z } from "zod";

/** The most a call's arguments may weigh, as JSON: the longest brief fits twice over. */
export const MAX_ARGS = 100_000;
/** The most of any one of them but the words and the brief of what is set: a time, a rule, a folder, a search. */
export const MAX_ARG = 2_000;

/** The first thing said on the line: the chats there use the hopkins that listens. (Paseo takes a subscription before the plugin may refuse it.) */
export const ReadySchema = z.object({ type: z.literal("ready") });

/** A chat's call of one of hopkins's tools, passed on as the chat made it. */
export const CallSchema = z.object({
  type: z.literal("call"),
  id: z.string().min(1).max(64),
  tool: z.string().min(1).max(64),
  args: z.unknown(),
  /** The chat that asks. It only labels what the call sets: which computer asks is known from the connection it comes by. */
  agent: z.object({ id: z.string(), title: z.string().nullable(), workspaceId: z.string().nullable(), cwd: z.string(), provider: z.string() }),
  /** The home folder there, to tell which folder here the chat's own one stands for ("~/work"). */
  home: z.string(),
});
export type Call = z.infer<typeof CallSchema>;

/** The app has a run of this task in view there: its tab is not closed under someone reading it. */
export const InViewSchema = z.object({ type: z.literal("in-view"), task: z.string().min(1).max(64) });

export const CallEventSchema = z.discriminatedUnion("type", [ReadySchema, CallSchema, InViewSchema]);
export type CallEvent = z.infer<typeof CallEventSchema>;

/** What a tool answered. */
export interface ToolAnswer {
  text: string;
  isError?: boolean;
}

/** Where this hopkins stands among the user's computers: what the app shows of it, and its settings screen says. */
export const PlaceViewSchema = z.object({
  /** It keeps nothing itself: its chats use the hopkins on another computer. */
  helper: z.boolean(),
  /** A helper: the hopkins its chats use is listening now. */
  heard: z.boolean(),
  /** What this computer's own hopkins still holds: reminders and tasks that are not done. */
  open: z.number(),
  /** The other computers connected to this Paseo: whether their chats may use this hopkins, and whether they do now. */
  computers: z.array(z.object({ id: z.string(), name: z.string(), online: z.boolean(), served: z.boolean(), listening: z.boolean() })),
});
export type PlaceView = z.infer<typeof PlaceViewSchema>;
