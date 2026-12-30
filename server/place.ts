// What a hopkins still keeps: the number its settings give before its computer's chats go to another one,
// and what a helper (helper.ts) has left over from before it was one.

import fs from "node:fs";
import path from "node:path";
import type { Reminder, Series, Task } from "../shared/model";
import { isOpen as isOpenReminder } from "./reminders";
import { STATE_FILE } from "./store";
import { isOpen as isOpenTask } from "./tasks";

interface Kept {
  reminders: readonly Pick<Reminder, "state">[];
  tasks: readonly Pick<Task, "state" | "series" | "kind">[];
  series: readonly Pick<Series, "state">[];
}

/** Reminders, tasks and recurring tasks that are not done. A recurring task is one, however many runs it has open. */
export function openThings({ reminders, tasks, series }: Kept): number {
  return (
    reminders.filter((r) => isOpenReminder(r as Reminder)).length +
    tasks.filter((t) => isOpenTask(t as Task) && !t.series && t.kind !== "check").length +
    series.filter((s) => s.state === "active" || s.state === "paused").length
  );
}

/** The same of what is in a data folder. It is only read: loading it as a store could rewrite it. */
export function openThingsIn(dataDir: string): number {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, STATE_FILE), "utf8")) as Partial<Kept & { elsewhere: Partial<Kept> }>;
    const all = <K extends "tasks" | "series">(key: K): Kept[K] => [...(state[key] ?? []), ...(state.elsewhere?.[key] ?? [])] as unknown as Kept[K];
    return openThings({ reminders: state.reminders ?? [], tasks: all("tasks"), series: all("series") });
  } catch {
    return 0; // nothing there, which is how a computer that was a helper from the start is
  }
}
