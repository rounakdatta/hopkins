// The bills feed: an address that lists the user's bills as JSON, and says which are paid
// (docs/bills.md). hopkins only asks it. An answer it cannot read whole is refused whole, so a bill
// is never quietly left out.

import { z } from "zod";
import { BILL_STATUSES, type BillMeaning } from "../shared/settings";
import { parseLocalIso } from "../shared/time";
import type { BillRules, Config } from "./config";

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
  /** What it means is the settings' (meaningOf). By default one of six: upcoming, due, unseen, paid, settled, carried. */
  status: z.string().min(1),
  amount: z.number(),
  /** What is still to pay of it. */
  left: z.number(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  statement_date: DaySchema,
  due_date: DaySchema,
  paid_on: DaySchema,
});
export type Bill = z.infer<typeof BillSchema>;

/** What each status the feed may send means (Settings → Bills). */
export type Statuses = BillRules["statuses"];

/** The six of docs/bills.md. */
const SIX: Statuses = new Map(Object.entries(BILL_STATUSES));

/** A bill with a status the settings give no meaning is one hopkins cannot read. */
const feedSchema = (statuses: Statuses) =>
  z.object({
    /** When the feed last read the bills, and up to when it has seen payments. */
    as_of: InstantSchema,
    payments_as_of: InstantSchema,
    bills: z
      .array(BillSchema.extend({ status: z.string().refine((s) => statuses.has(s), "a status with no meaning") }))
      .refine((bills) => new Set(bills.map((b) => b.id)).size === bills.length, "one id twice"),
  });
export type Feed = z.infer<ReturnType<typeof feedSchema>>;

/**
 * What hopkins does with it. A bill kept from an earlier look may have a status the settings have
 * since dropped: one of the six keeps its usual meaning, and any other has none (undefined).
 */
export const meaningOf = (bill: Pick<Bill, "status">, cfg: Pick<Config, "billRules">): BillMeaning | undefined =>
  cfg.billRules.statuses.get(bill.status) ?? SIX.get(bill.status);

/** To pay or to check, as far as the feed knows. */
export const isOwed = (bill: Pick<Bill, "status">, cfg: Pick<Config, "billRules">) => {
  const meaning = meaningOf(bill, cfg);
  return meaning === "pay" || meaning === "check";
};

/** Reads the feed. An error finishes the sentence "The bills feed …", and never quotes what was sent. */
export async function readFeed(url: string, get: typeof fetch, statuses: Statuses = SIX): Promise<Feed> {
  const res = await get(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => {
    throw new Error("hasn't answered");
  });
  if (!res.ok) throw new Error(`has answered ${res.status}`);
  const feed = feedSchema(statuses).safeParse(await res.json().catch(() => null));
  if (!feed.success) throw new Error(`hasn't sent a list of bills (${feed.error.issues[0]?.path.join(".") || "not JSON"})`);
  return feed.data;
}
