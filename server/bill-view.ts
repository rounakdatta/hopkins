// A bill in words: one line, the same in every view and message ("₹4,250 · due Thursday"), what its
// picked-up card adds, and the list of them all under the desk.

import type { BillList, Reminder, TodayItem } from "../shared/model";
import { addDays, dayLabel, daysBetween, formatDay, formatLocalIso, localDateOf, parseLocalIso, whenPhrase, zonedToInstant } from "../shared/time";
import { isOwed, type Bill, type Feed } from "./bill-feed";
import type { Config } from "./config";
import { normalizeText } from "./reminders";
import type { BillRecord, Store } from "./store";

/** How long a paid bill stays in the list. */
const PAID_DAYS = 31;

/** The thing to do about it: its reminder's words. */
export const billText = (bill: Bill) => normalizeText(`${bill.status === "unseen" ? "check" : "pay"} the ${bill.name} bill`);

/** "₹4,250", "₹1,23,456.50": no paise when there are none. */
function money(bill: Bill, amount = bill.amount): string {
  const digits = Number.isInteger(amount) ? 0 : 2;
  return new Intl.NumberFormat(bill.currency === "INR" ? "en-IN" : "en-US", { style: "currency", currency: bill.currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
}

/** Days from today to a calendar day ("2027-01-10"): below zero once it is past. */
export const daysTo = (day: string, cfg: Config, now: number) => daysBetween(localDateOf(now, cfg.tz), parseLocalIso(day)!);

/** A calendar day inside a sentence: "today", "Thursday", "Tue 26 Jan". */
function dayWords(day: string, cfg: Config, now: number): string {
  const label = dayLabel(zonedToInstant({ ...parseLocalIso(day)!, hour: 12 }, cfg.tz), cfg.tz, now);
  return /^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : label;
}

const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ");

/** A bill in one line: "₹4,250 · due Thursday", "₹1,250 left of ₹4,250 · was due yesterday", "Paid ₹4,250 on Mon 25 Jan". */
export function billLine(bill: Bill, cfg: Config, now: number): string {
  switch (bill.status) {
    case "due":
      return join(
        bill.left < bill.amount ? `${money(bill, bill.left)} left of ${money(bill)}` : money(bill),
        bill.due_date && `${daysTo(bill.due_date, cfg, now) < 0 ? "was due" : "due"} ${dayWords(bill.due_date, cfg, now)}`,
      );
    case "unseen":
      return bill.amount > 0 ? `About ${money(bill)} · its statement hasn't arrived` : "Its statement hasn't arrived";
    case "upcoming":
      return join(bill.amount > 0 ? `${money(bill)} so far` : "Nothing so far", bill.statement_date && `statement ${dayWords(bill.statement_date, cfg, now)}`);
    case "paid":
      return `Paid ${money(bill)}${bill.paid_on ? ` on ${formatDay(parseLocalIso(bill.paid_on)!)}` : ""}`;
    case "settled":
      return "Nothing to pay";
    case "carried":
      return "Now part of its next bill";
  }
}

/** The same for a message or a tool's answer about a reminder, with whether it is paid and why it is back; null when it is about no bill. */
export function billWords(store: Store, r: Reminder, cfg: Config, now: number): string | null {
  const { bill, back } = store.billOf(r.id) ?? {};
  if (!bill) return null;
  return isOwed(bill) ? `not paid yet: ${billLine(bill, cfg, now)}${back ? ` (back because ${back})` : ""}` : billLine(bill, cfg, now);
}

/** "Payments seen up to 6:30am today.", "… yesterday at 6:30am.", "… Fri 22 Jan at 6:30am." */
function seenLine(feed: Feed | null, cfg: Config, now: number): string | null {
  if (!feed?.payments_as_of) return null;
  const when = whenPhrase(feed.payments_as_of, cfg.tz, now, cfg.clock).replace(/^at (.*)$/, "$1 today").replace(/^on /, "");
  return `Payments seen up to ${when}.`;
}

/** What a bill's card says besides its words, on its face and picked up. */
export function billItem({ bill, back }: BillRecord, feed: Feed | null, cfg: Config, now: number): NonNullable<TodayItem["bill"]> {
  const statement = parseLocalIso(bill.statement_date);
  const closes =
    bill.status === "unseen"
      ? "It can't close by itself without a statement: mark it done once you've checked."
      : ["Closes by itself once the payment shows.", seenLine(feed, cfg, now)].filter(Boolean).join(" ");
  return {
    line: billLine(bill, cfg, now),
    about: statement && `${bill.status === "unseen" ? "Its statement was expected on" : "From the statement of"} ${formatDay(statement)}.`,
    back: back ?? null,
    closes: cfg.billsUrl && isOwed(bill) ? closes : null,
    // Only while that is further off than the choices every reminder has.
    later: bill.due_date && daysTo(bill.due_date, cfg, now) >= 5 ? { label: "3 days before it's due", until: formatLocalIso({ ...addDays(parseLocalIso(bill.due_date)!, -3), ...cfg.morning }) } : null,
  };
}

/** Every bill in the feed: what is to pay (the soonest first), to check, coming, and what was paid this past month. */
export function billList(feed: Feed, cfg: Config, now: number): BillList {
  const pick = (status: Bill["status"], by: "due_date" | "statement_date" | "paid_on") => feed.bills.filter((b) => b.status === status).sort((a, b) => a[by].localeCompare(b[by]));
  const owed = pick("due", "due_date");
  const check = pick("unseen", "statement_date");
  const coming = pick("upcoming", "statement_date");
  const paid = pick("paid", "paid_on").filter((b) => b.paid_on !== "" && daysTo(b.paid_on, cfg, now) >= -PAID_DAYS).reverse();
  const next = coming.find((b) => b.statement_date);
  // One sum only for one currency, added up in whole paise (0.1 + 0.2 is 0.3 here).
  const sum = new Set(owed.map((b) => b.currency)).size === 1 && money(owed[0]!, owed.reduce((paise, b) => paise + Math.round(b.left * 100), 0) / 100);
  return {
    summary: join(
      owed.length ? [`${owed.length} to pay`, sum].filter(Boolean).join(", ") : !check.length && "nothing to pay",
      check.length > 0 && `${check.length} to check`,
      owed.length + check.length === 0 && next && `next statement ${dayWords(next.statement_date, cfg, now)}`,
    ),
    rows: [...owed, ...check, ...coming, ...paid].map((b) => ({ id: b.id, name: b.name, line: billLine(b, cfg, now) })),
    seen: seenLine(feed, cfg, now),
  };
}
