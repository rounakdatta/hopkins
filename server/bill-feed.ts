// The bills feed: an address that lists the user's bills as JSON, and says which are paid
// (docs/bills.md). hopkins only asks it. An answer it cannot read whole is refused whole, so a bill
// is never quietly left out.

import { z } from "zod";
import { parseLocalIso } from "../shared/time";

/** A calendar day, "2027-01-26", or "" for none. */
const DaySchema = z
  .string()
  .refine((s) => s === "" || (s.length === 10 && parseLocalIso(s) !== null), "not a day")
  .default("");

const InstantSchema = z
  .string()
  .nullable()
  .default(null)
  .transform((s) => (s ? Date.parse(s) : null))
  .refine((t) => t === null || Number.isFinite(t), "not a time");

export const BillSchema = z.object({
  /** The feed's own id for it: the same for the bill's whole life. */
  id: z.string().min(1),
  /** As it reads in "pay the … bill". */
  name: z.string().min(1).max(100),
  /**
   * - upcoming: no statement yet; `amount` is what it stands at
   * - due: to pay
   * - unseen: its statement should have come by now and has not; `amount` is an estimate, or 0
   * - paid
   * - settled: nothing to pay
   * - carried: never seen paid, and now part of the next bill
   */
  status: z.enum(["upcoming", "due", "unseen", "paid", "settled", "carried"]),
  amount: z.number(),
  /** What is still to pay of it. */
  left: z.number(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  statement_date: DaySchema,
  due_date: DaySchema,
  paid_on: DaySchema,
});
export type Bill = z.infer<typeof BillSchema>;

const FeedSchema = z.object({
  /** When the feed last read the bills, and up to when it has seen payments. */
  as_of: InstantSchema,
  payments_as_of: InstantSchema,
  bills: z.array(BillSchema).refine((bills) => new Set(bills.map((b) => b.id)).size === bills.length, "one id twice"),
});
export type Feed = z.infer<typeof FeedSchema>;

/** To pay, as far as the feed knows. */
export const isOwed = (bill: Bill) => bill.status === "due" || bill.status === "unseen";

/** Reads the feed. An error finishes the sentence "The bills feed …", and never quotes what was sent. */
export async function readFeed(url: string, get: typeof fetch): Promise<Feed> {
  const res = await get(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => {
    throw new Error("hasn't answered");
  });
  if (!res.ok) throw new Error(`has answered ${res.status}`);
  const feed = FeedSchema.safeParse(await res.json().catch(() => null));
  if (!feed.success) throw new Error(`hasn't sent a list of bills (${feed.error.issues[0]?.path.join(".") || "not JSON"})`);
  return feed.data;
}
