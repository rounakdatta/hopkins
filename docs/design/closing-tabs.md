# Closing a done run's tab

Status: 0.5.1 (30 Nov 2026). Builds on 0.5.0 (the supervisor) and 0.4.4 (runs are tabs).

Every run hopkins starts is a tab in its folder's workspace, and nothing closed them: by 30 Nov the "personal" workspace held 126 run tabs, most of them long finished. Now a run's tab closes once its task's work is done and you have been told, and stays open whenever it may still matter to you.

## What it feels like

A task finishes at 10:02pm. Its report arrives in the hopkins conversation; a minute later its tab is gone. Runs still lists it under Finished, and a tap opens it: the whole conversation, with Paseo's *This agent is archived · Unarchive*. History finds it by the task's name. Typing into it brings its tab back.

A run that asks you something, didn't work, or is still at work keeps its tab. So does a run you typed into yourself: it is your conversation now, Runs says *You took it over*, and hopkins never closes it. If you are reading a done run when its minute is up, it waits until you have been away from it for two minutes.

## What Paseo allows, and what hopkins does with it

| Question | Paseo 0.16.1 / apps 0.18.1 | So |
|---|---|---|
| Can a plugin close a tab? | No tab API. A workspace's tabs are its agents that are not archived; the tab's own close button archives the agent (`close_items` → `archiveAgentForClose`, the same as `archive_agent`). | Closing is `agents.ref(id).archive()`, exactly what the close button does. It works the same in every app, Android included, because it is server state. |
| Does archiving lose anything? | It sets `archivedAt` on the record, stops the idle process, keeps the record, the timeline and the provider's session (Claude's transcript; providers with a native archive get it archived reversibly). | Nothing is deleted. The app opens an archived agent with its history and an Unarchive button; a message sent to it unarchives it. |
| Which agents are hopkins's? | Labels `hopkins.role` and `hopkins.task`, set at creation. | A run is closed only if it is in the task's own record (`task.runs`) **and** Paseo's labels name that task. Never by a tab's name; never the conversation (`role` "thread"). |
| Is the report delivered? | hopkins's own delivery queue knows. | The task's done delivery must be sent (or merged into a sent quiet-hours note). Six hours undelivered no longer holds it. |
| Which tab is in view? | Each app's focused agent is in its heartbeat, private to the daemon. A plugin component can ask for the focused composer (`useComposers({ focused: true })`), whose agent metadata carries `hopkins.task`. | The sidebar row reports the focused run's task every 30 s; a run in view, or seen in the last two minutes, is held. After hopkins starts, nothing closes for two minutes, so the apps report first. Checked on the 0.18.1 web app at desktop and phone sizes (with the drawer closed). |
| Did the user type into it? | `lastUserMessageAt` records only the latest message's time. The timeline has each message's id: hopkins's carry `hopkins-…`; the brief's opening, "hopkins: …" notes and a check's opening are hopkins's words. **Reading a timeline loads an unloaded agent** (its process starts). | When `lastUserMessageAt` moves past the last check, hopkins reads the run's recent messages (that message just loaded it, so nothing starts) and marks the run *yours* for good if one is not its own. Every look and every send of hopkins's checks first, so its own later message cannot hide yours. If the messages cannot be read, the times decide (a message over two minutes after hopkins's own). Claude's injected `<task-notification>`s and a stop's marker are nobody's typing. |

## The rules

A task's runs are closed when the task is **done**, its report was delivered, the grace (60 s, a setting) has passed since, and no run of it was in view in the last two minutes. Then, run by run:

- in its record and labelled as this task's run, not the hopkins conversation;
- not at work: no turn, no background job, no permission waiting (looked at again a minute later);
- not typed into by the user (kept for good, and logged);
- already archived: recorded, not archived again.

Earlier tries of the task (retries, fresh resumes) close with the last one, marked *superseded*, on the same rules. Every decision but "wait" is recorded on the run (`closed`, `kept`), so a reload never decides twice and a run you reopened is never closed again. Each close and keep is a line in `closed-runs.jsonl` in hopkins's data folder (task, run, title, why, when).

Runs done before 0.5.1 are never closed by it (`closeRunsSince`, set on its first start): the one-time tidy (`scripts/tidy-old-runs.mjs`) is for those, with the same rules, its own plan file, and batches.

## Settings and overrides

- `closeDoneRuns` (on) and `closeDoneRunsAfterSeconds` (60).
- `hopkins_task` `keepOpen: true` keeps a task's tabs.
- Unarchive (or type into) a closed run: it stays open.

## Not done

- No "close" button in Runs: the tab's own close does it.
- A message the user typed within two minutes of one of hopkins's, into a run whose messages can no longer be read (the daemon restarted in between), is not seen. The run would close; it is still one tap away in Runs and History.
