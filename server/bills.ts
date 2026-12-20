// Bills: the user's feed lists them and says which are paid; hopkins looks every quarter of an
// hour, and before it brings one up. Each bill to pay is an ordinary reminder that stays under
// "Needs you": it goes out when the bill arrives, comes back on the days before its due day that the
// settings name (and each day it is late), and closes by itself once the feed has it paid. What
// each status means is the settings' too. Rules only, no model: what the feed does not say is never
// guessed.

import { createHash } from "node:crypto";
import type { Reminder } from "../shared/model";
import { addDays, DAY, daysBetween, formatDay, localDateOf, parseLocalIso, whenPhrase, zonedToInstant, type LocalDate } from "../shared/time";
import { isOwed, meaningOf, readFeed, type Bill, type Feed } from "./bill-feed";
import { billLine, billText, daysTo, isPaid } from "./bill-view";
import type { Config } from "./config";
import { isNight } from "./delivery";
import { errorText, type Logger } from "./log";
import { quote } from "./prompts";
import { isOpen, type Clock, type Reminders } from "./reminders";
import type { BillRecord, Store } from "./store";

const MINUTE = 60_000;
const LOOK_EVERY_MS = 15 * MINUTE;
/** The feed may go this long without reading the bills (a day, and slack for one that reads daily), and without seeing payments, before its word is old. */
const BILLS_OLD_MS = 1.5 * DAY;
const PAYMENTS_OLD_MS = 3 * DAY;
/** Trouble with the feed shows on Today after this long, and is told, once, after a day. */
const SHOW_TROUBLE_MS = 2 * 60 * MINUTE;
const TELL_TROUBLE_MS = DAY;

/** A bill's reminder: its id is made from the bill's, so one bill can never have two. */
export const reminderIdOf = (bill: Pick<Bill, "id">) => `r_${createHash("sha256").update(bill.id).digest("hex").slice(0, 10)}`;

export class Bills {
  /** The feed as last read, for the list under the desk. In memory only: a start reads it again at once. */
  feed: Feed | null = null;
  private url = "";
  private lookedAt = 0;
  private looking: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly reminders: Reminders,
    /** Tells the user something in the hopkins conversation. */
    private readonly notify: (text: string, now: number) => void,
    /** A look ended: send what is due, and refresh what is on screen. */
    private readonly changed: () => void,
    private readonly clock: Clock,
    private readonly config: () => Config,
    private readonly log: Logger,
    private readonly get: typeof fetch = fetch,
  ) {}

  /** Starts a look when it is time, or when a bill is to be brought back (it may be paid by now). */
  tick(now: number): void {
    const { billsUrl } = this.config();
    if (billsUrl !== this.url) {
      this.url = billsUrl;
      this.feed = null;
      this.lookedAt = 0;
    }
    if (!billsUrl) return;
    if (Math.abs(now - this.lookedAt) >= (this.calls(now).length > 0 ? MINUTE : LOOK_EVERY_MS)) void this.look();
  }

  /** Right before reminders go out: a bill among them may be paid by now, and is important from the day the settings name. */
  async freshen(ids: readonly string[]): Promise<void> {
    const bills = ids.filter((id) => this.store.billOf(id));
    if (bills.length === 0 || !this.config().billsUrl) return;
    await this.look();
    for (const id of bills) {
      const cfg = this.config();
      const bill = this.store.billOf(id)?.bill;
      const near = bill && isOwed(bill, cfg) && bill.due_date && daysTo(bill.due_date, cfg, this.clock.now()) <= cfg.billRules.important;
      if (near && !this.store.get(id)?.important) this.reminders.change(id, { important: true });
    }
  }

  /** Nothing is written after this, not even by a look under way. */
  stop(): void {
    this.stopped = true;
  }

  /** One at a time: whoever needs a look while one is under way waits for that one. */
  private look(): Promise<void> {
    return (this.looking ??= this.read(this.config().billsUrl)
      .catch((err) => this.log.error("bills could not be looked over", { error: errorText(err) }))
      .finally(() => {
        this.looking = null;
      }));
  }

  private async read(url: string): Promise<void> {
    let feed: Feed | null = null;
    let why = "";
    try {
      feed = await readFeed(url, this.get, this.config().billRules.statuses);
    } catch (err) {
      why = errorText(err);
    }
    // Stopped, turned off or moved to another address meanwhile: this answer is nobody's.
    if (this.stopped || url !== this.config().billsUrl) return;
    const now = this.clock.now();
    this.lookedAt = now;
    if (feed) this.feed = feed;
    // Its last word holds while it is down: what it said in the night is not lost by morning.
    if (this.feed) this.settle(this.feed, now);
    this.judge(feed, why, now);
    for (const id of this.calls(now)) this.reminders.ring(id, now);
    this.changed();
  }

  /** Brings every bill's reminder in line with the feed. At night no card moves, but for one that is going out or asked again. */
  private settle(feed: Feed, now: number): void {
    const cfg = this.config();
    const before = JSON.stringify(this.store.bills());
    const going = isNight(cfg, now) && new Set([...this.reminders.dueNow(now), ...this.reminders.repingsDue(now)].map((r) => r.id));
    const paid: Bill[] = [];
    for (const bill of feed.bills) {
      if (going && !going.has(reminderIdOf(bill))) continue;
      // This answer may be one read before the settings changed: a status they have dropped since means
      // nothing here, not even one of the six (their usual meaning is only for a bill kept from it).
      const meaning = cfg.billRules.statuses.get(bill.status);
      if (meaning === "pay" || meaning === "check") this.owed(bill, feed, now);
      else if ((meaning === "done" || meaning === "dropped") && this.over(bill, meaning)) paid.push(bill);
    }
    // A record is kept as long as its reminder, or while the feed has the bill. A bill missing from the feed closes nothing.
    const listed = new Set(feed.bills.map(reminderIdOf));
    const { records, ...rest } = this.store.bills();
    this.store.setBills({ ...rest, records: Object.fromEntries(Object.entries(records).filter(([id]) => listed.has(id) || this.store.get(id))) });
    if (JSON.stringify(this.store.bills()) !== before) this.store.save();
    if (paid.length > 0) this.notify(`Paid, so off their list: ${paid.map((b) => `the ${quote(b.name)} bill (${billLine(b, this.config(), now)})`).join(", ")}.`, now);
  }

  /** Paid, or nothing left to pay: its reminder closes. True when that is news (paid, and they had not marked it done themselves). */
  private over(bill: Bill, as: "done" | "dropped"): boolean {
    const id = reminderIdOf(bill);
    const was = this.store.billOf(id);
    const r = this.store.get(id);
    const closes = r !== undefined && isOpen(r) && !was?.closed; // closed once, and opened again by them: it stays open
    if (closes) {
      // Done would only answer for this time of one they made repeat.
      if (r.repeat) this.reminders.change(id, { repeat: null });
      this.reminders.close(id, as);
    }
    if (was || closes) this.keep(id, { ...was, bill, closed: true }); // else first seen already over: it never had a reminder
    return closes && isPaid(bill, this.config());
  }

  /** To pay: it goes out when it is new, and comes back if it was closed and still is not paid. */
  private owed(bill: Bill, feed: Feed, now: number): void {
    const cfg = this.config();
    const id = reminderIdOf(bill);
    const was = this.store.billOf(id);
    const r = this.store.get(id);
    // Something to check that is now to pay is news.
    const isNew = was ? meaningOf(was.bill, cfg) === "check" && meaningOf(bill, cfg) === "pay" : !r;
    const back = isNew ? null : this.whyBack(bill, was, r, feed);
    if (!isNew && !back) return this.keep(id, { ...was, bill, closed: undefined });
    // Words they changed are kept; hopkins's own ("pay …", "check …") give way.
    const ours = [false, true].map((check) => billText(was?.bill ?? bill, check));
    const text = r && was && !ours.includes(r.text) ? undefined : billText(bill, meaningOf(bill, cfg) === "check");
    this.keep(id, { bill, ...(back ? { back } : {}), ...(back && !was?.closed ? { doubted: true } : {}) });
    this.reminders.ring(id, Math.max(now, this.morning(localDateOf(now, cfg.tz))), text);
  }

  /** Why a closed one comes back, or null: the feed took its word back, or no payment followed their "done" (said once). */
  private whyBack(bill: Bill, was: BillRecord | undefined, r: Reminder | undefined, feed: Feed): string | null {
    if (!r || isOpen(r)) return null; // open already, or forgotten for good
    if (was?.closed) return `it showed as ${isPaid(was.bill, this.config()) ? "paid" : "nothing to pay"}, and no longer does`;
    // A payment shows within a day of the feed's next look at the bank; for one to check (a statement that never came), none can.
    const unpaid = meaningOf(bill, this.config()) === "pay" && r.state === "done" && !was?.doubted && (feed.payments_as_of ?? 0) - r.closedAt! >= DAY;
    if (!unpaid) return null;
    return `it was marked done on ${formatDay(localDateOf(r.closedAt!, this.config().tz))}, but ${bill.left < bill.amount ? "only a part shows as paid" : "no payment has shown since"}`;
  }

  /**
   * The bills to bring back now: in the morning of each day before the due day that the settings name
   * (by default three days before, the day before and the day itself), and each day after it.
   */
  private calls(now: number): string[] {
    const cfg = this.config();
    const { days: before, late, important } = cfg.billRules;
    const today = localDateOf(now, cfg.tz);
    if (isNight(cfg, now) || now < this.morning(today)) return [];
    const midnight = (d: LocalDate) => zonedToInstant({ ...d, hour: 0, minute: 0 }, cfg.tz);
    return Object.entries(this.store.bills().records).flatMap(([id, { bill }]) => {
      const r = this.store.get(id);
      const due = parseLocalIso(bill.due_date);
      if (!r || !isOpen(r) || !isOwed(bill, cfg) || !due) return [];
      const left = daysBetween(today, due); // days to go; once it is late, below zero
      // Its last call day up to today, in days to go: today once it is late, or else the nearest day
      // before its due day that is not still ahead (by default, two days before, that is three days before).
      const call = left < 0 && late ? left : before.findLast((n) => n >= left);
      if (call === undefined) return [];
      // It went out since then, at whatever hour they were up.
      const out = r.last?.firedAt ?? 0;
      if (out >= midnight(addDays(due, -call)) && !isNight(cfg, out)) return [];
      // The first call after its day waits until every payment made by the due day would show.
      if (left === -1 && this.feed?.payments_as_of && this.feed.payments_as_of < midnight(today)) return [];
      if (r.state !== "fired") {
        // Going out today already, or put off by them. Before it is important their time holds. From then on
        // no put-off sleeps through a call, but once it is late one holds if they have heard of it since then;
        // never a repeat of theirs.
        const held = r.dueAt !== null && r.dueAt < midnight(addDays(today, 1));
        const heard = out >= midnight(addDays(due, -important));
        if (held || (call >= 0 && call > important) || (left < 0 && heard && !r.repeat)) return [];
      }
      return [id];
    });
  }

  /** Notes when the feed cannot be read, or its word is old, and when that ends. Told once, after a day. */
  private judge(feed: Feed | null, why: string, now: number): void {
    const { trouble: was, ...bills } = this.store.bills();
    const old = (at: number | null, most: number) => at === null || now - at > most;
    const wrong = !feed
      ? { since: now, why }
      : old(feed.as_of, BILLS_OLD_MS)
        ? { since: feed.as_of ?? now, why: "has read no bills" }
        : feed.payments_as_of !== null && old(feed.payments_as_of, PAYMENTS_OLD_MS)
          ? { since: feed.payments_as_of, why: "has seen no payments" }
          : null;
    const trouble = wrong && { ...was, since: Math.min(wrong.since, was?.since ?? now), why: wrong.why };
    const tell = trouble && !trouble.told && now - trouble.since >= TELL_TROUBLE_MS && !isNight(this.config(), now);
    if (tell) trouble.told = true;
    if (JSON.stringify(trouble ?? undefined) === JSON.stringify(was)) return;
    this.store.setBills({ ...bills, ...(trouble ? { trouble } : {}) });
    this.store.save();
    if (!was && trouble) this.log.warn("the bills feed is in trouble", { why: trouble.why });
    if (tell) this.notify(this.troubleLine(trouble, now), now);
  }

  /** For the top of Today, while the feed has been in trouble for a while. */
  problem(now: number): string | null {
    const { trouble } = this.store.bills();
    return this.config().billsUrl && trouble && now - trouble.since >= SHOW_TROUBLE_MS ? this.troubleLine(trouble, now) : null;
  }

  private troubleLine(trouble: { since: number; why: string }, now: number): string {
    const { tz, clock } = this.config();
    return `The bills feed ${trouble.why} since ${whenPhrase(trouble.since, tz, now, clock).replace(/^(at|on) /, "")}. A bill you pay stays here until it does.`;
  }

  private morning(day: LocalDate): number {
    const { tz, morning } = this.config();
    return zonedToInstant({ ...day, ...morning }, tz);
  }

  /** In memory: whoever changes the reminder next saves both at once, and settle() saves the rest. */
  private keep(id: string, record: BillRecord): void {
    const bills = this.store.bills();
    this.store.setBills({ ...bills, records: { ...bills.records, [id]: record } });
  }
}
