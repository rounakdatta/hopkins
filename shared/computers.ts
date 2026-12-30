// Where a task runs, in words and in one place: hopkins's own computer unless it names another one
// connected to the same Paseo. Pure, for the server and the app alike.

import type { Computer } from "./model";

/** What a task, a series or a card says about where it runs. */
export interface Placed {
  computer?: Computer | undefined;
  away?: { since: number; until?: number | undefined } | undefined;
}

/** Its computer cannot be reached now, and it has something to do there. */
export function isAway(x: Placed): boolean {
  return Boolean(x.computer && x.away && x.away.until === undefined);
}

/**
 * Whose absence kept it from running at its time: its computer's, when that was the one away, else
 * hopkins's own ("heron was offline then", "hopkins was offline then").
 */
export function whoWasOffline(x: Placed): string {
  return x.computer && x.away ? x.computer.name : "hopkins";
}

/** " on heron", to end a phrase with; nothing for hopkins's own computer. */
export function onComputer(x: Placed): string {
  return x.computer ? ` on ${x.computer.name}` : "";
}

/** One key per computer ("" for hopkins's own): what happens on one never counts for another. */
export function computerKey(x: Placed | undefined): string {
  return x?.computer?.id ?? "";
}

/**
 * A computer's name as hopkins says it. It comes from Paseo's settings or from the other computer
 * itself, and it ends up in messages, so it is kept to one short line of plain words.
 */
export function plainName(name: string | null | undefined, id: string): string {
  const words = (name ?? "")
    .replace(/[\u0000-\u001f\u007f<>"“”`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return words || id;
}
