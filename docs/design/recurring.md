# Recurring tasks

Status: built for 0.5.2 (4 Dec 2026). Builds on 0.5.0 (the supervisor) and 0.5.1 (done runs' tabs close).

A task can repeat: *every day at 1am, 6am, 11am, 4pm and 9pm, refresh my cloud logins*, or *on the 3rd of every month at 10, file my payslip*. One task stands for the whole series, and every view shows it as one row, in the same language as a repeating reminder.

## Why

Until 0.5.1 a task ran once. A job that had to repeat was built from one-off tasks: fifteen "auth refresh (HH:MM slot)" tasks for the next three days, each run's brief telling it to create the missing ones. It worked, but the Today screen showed one card per time (24 under Coming up, three a day for one job), and the schedule depended on each run remembering to top it up.

## What it looks like

**Coming up.** One row at the next run, with the anatomy of *go to bed · every day*:

```
4pm
Lyric accounts auth refresh
↻ 5 times a day · 1am, 6am, 11am, 4pm and 9pm
✓ last run 11am: all healthy
```

Before its first run the second line says *hopkins will do this each time*. A time it skipped says so instead (*skipped 9pm: the previous run was still going*); a run at work says *running since 4pm*; one that did not work says *last run 4pm didn't work: …* in the warning colour. Picked up, the card lists the whole rule, the next few times, the last runs (each opens its conversation), what it skipped, and **Run now**, **Pause**/**Resume** and **Stop repeating**.

**Elsewhere, the same words.**

- The machine holds the run at work like any task's (one at a time).
- A run that asks something lands in *Needs you* like any task's.
- The basket keeps a series' runs of one day on one card: *3 runs today · last: all healthy*, every run inside it.
- Day, Week and Month show one card a day per series with that day's times, and count it once.
- Runs lists the series once: the run that matters now on its face (one that needs you, then one at work, else the latest), *5 times a day · 12 runs*, and its other runs folded under it.
- The daily notes list it once: *"Lyric accounts auth refresh" at 4pm and 9pm (it repeats: 5 times a day)*.
- `hopkins_task list` gives it one line: `s_… · "Lyric accounts auth refresh" · repeats 5 times a day, at 1am, 6am, 11am, 4pm and 9pm · next 4pm · last run 11am: done ("all healthy") · 12 runs`.
- A run's report says which run it was: *Lyric auth refresh, 4pm run: all healthy*. Its tab is named *Lyric accounts auth refresh · 4pm*.

## The repeat

`hopkins_task` `create` takes `repeat`, the same words as `hopkins_remind` (`"daily"`, `"weekdays"`, `"every monday"`, `"on the 3rd of every month"`, `"yearly"`, or a rule with `every`, `interval`, `on`, `day`, `nth`, `until`, `count`), plus two things only tasks need:

- **Several times a day**: `at: ["01:00","06:00","11:00","16:00","21:00"]` (or a phrase: `"daily at 1am, 6am and 9pm"`, `"5 times a day at 01:00, …"`, `"weekdays at 9am and 5pm"`). Wall-clock times on each day the rule comes round, so 9am stays 9am across daylight saving. This is the clearest form for a fixed schedule, and the one to use for a window ("every 2 hours from 9 to 9" is `at` with those times).
- **An even interval**: `"every 5 hours"`, `"every 30 minutes"`, `{every: "hour"|"minute", interval}`. Absolute time from the first run (`when`, required).

`when` is the first run (it also sets the time of day of a once-a-day rule); with `at` it may be left out (from now). `until` is the last date it may run; `count` is how many runs it starts. A time it skipped does not count.

How it reads: times that are not evenly spaced round the clock are *5 times a day* (with the times), never *every 5 hours*; evenly spaced ones are *every 6 hours*; a once-a-day rule reads as a reminder's (*on the 3rd of every month*, *every weekday*).

## The model

A **series** (`state.json` → `series[]`, ids `s_…`) keeps the words, the brief, the rule and where it starts (`anchor`), its state (`active`, `paused`, `ended`, `cancelled`), `doneUpTo` (every time up to it has been handled), `nextAt`, `runs`, and the last 30 skips.

Each time it is due, hopkins makes an **ordinary task** of that time, linked by `task.series = {id, at}`, with the series' brief. The 0.5 supervisor runs it exactly as any task: resumed if it dies, retried when that could work, never two runs of it at once, its tab closed once done. Nothing for a later time exists until that time comes, so no view can show one card per occurrence.

Making the run and moving `doneUpTo` past its time are one save of the state file: a restart at any moment leaves either both or neither, so a time is never run twice and never lost.

## The rules

- **Missed while offline.** When hopkins comes back, the latest time that went by runs late if it is within the grace (90 minutes by default; `graceMinutes` per series), marked late (*it ran late: hopkins was offline at 4pm*). Every other time that went by is skipped, with one note (*skipped 4pm: hopkins was offline then (4 times)*). Never doubled: one run at most per tick, for the latest time only. A run made but never started (hopkins went down at once) is dropped as skipped once past the grace, never started hours late. The supervisor's own late rule (a model's judgement, then *missed / run it now*) does not apply to series runs: the next time comes anyway.
- **Telling.** A skipped time is shown on the row. The first one in a row (since the last run started) is also told, with why and the next run (*"Lyric accounts auth refresh": skipped the 9pm run: the previous run was still going. Next run tomorrow 1am.*); the ones after it only show, until a run goes again. A retry that could not run in time is told too.
- **Single flight.** If an earlier run of the series is still going, this time is skipped with a visible note. *Still going* means at work, about to start, being picked up again, waiting for a usage limit to reset, queued for room, or held for a sign-in, a prerequisite, a permission or a pause of yours: each of those carries on by itself (or at your word), so a second run would overlap it. A run that asked you something (or stopped without saying how it went) is idle: the next time starts on schedule, and the earlier question stays answerable.
- **Retries.** The supervisor's retry rules apply to each run, except that a retry is never set at or after the series' next run (that run does the same job). An earlier run's pending retry gives way when the next time comes: it settles as failed, and the new run starts.
- **Until and count.** After its last date, or once it has started `count` runs, the series ends (*it ran 3 times*). Its runs stay.
- **Pause and resume.** Paused, no run starts; a run not started yet is called off; a run at work finishes. Resumed, it starts from the next time after now: the times in between are not run later.
- **Cancel.** Stops what is to come: no new runs, and runs not started yet are called off. A run at work and the runs before are never touched.
- **Run now.** An extra run now, unless one is still going. The schedule (and its count) stays as it is. *Try again* or *Resume* on an earlier run is refused while another run of the series is going.
- **One id per run.** A run's task id comes from its series and its minute, so two hopkins processes that ever made the same run would make the same task, and Paseo's start key (which carries it) one agent.
- **Asking twice.** Creating the same series again (same words, same rule) returns the one that exists.
- **Controls are yours.** Pause, resume and stop act for the user, so as with runs, only the hopkins conversation and the Today screen may use them; any agent may create, list, cancel or run one now.

## Quiet when healthy

Opt-in per series, off by default: `quiet: "Lyric auth: all healthy"` (a report that starts with these words, any case) or `quiet: "/^Lyric auth: all healthy\\.?$/"` (a regular expression over the whole report, for an exact match). A **done** report that matches is kept on the row (*last run 6am: all healthy*) and in Runs, and not posted to the hopkins conversation (no message, no notification). Everything else is told as usual: a refresh that happened, something left for you, a failure, a retry, a run that needs you or stopped without a word. A run they already heard about (a retry notice, a question, a stall, a long wait), or answered, always ends with its outcome told. Because the prefix form matches the start only, a report that begins *all healthy* but adds a second line (say, slots missed) is quiet too: use the regular expression when that matters. Its tab closes as any done run's does.

## Store and rollback

`series` is a new top-level key. Unknown keys and fields are kept by every release since 0.5 (the state and task schemas are loose), so an older hopkins loads and saves the file without losing the series or the runs' links. A series this release cannot read (a later release's) is kept aside as it was, never dropped. Ended and cancelled series are kept (the last 50) so Runs and the list can name them; their runs are tasks and follow the tasks' own retention.

## The backstop

An older hopkins starts no runs for a series. On a host where a restart brings back the image's version (a live upgrade that the image does not carry yet), a series would simply stop, silently. So each live series keeps one **backstop**: a dormant one-off task at its next time (`task.dormant = {series}`), named *… (backstop)*.

- This release never sees it: the store keeps it out of the task list and writes it into the file's tasks, so nothing shows, counts or starts it. It moves with the series' next time, and goes when the series pauses, ends or is cancelled.
- An older hopkins finds an ordinary scheduled task and runs it at that time. Its brief says: do this run's job (the series' brief follows), keep the schedule going as one-off tasks *… (backstop)* for the next 72 hours (or the next three times, for one that runs less often than daily), each with the same brief, and say that hopkins fell back to one-off tasks.
- Back on a release that runs series, those one-offs (found by the backstop's words and the series' id) are cancelled, the times the older one already ran count as done (never run twice), and the series goes on: one schedule, never two.

## Tests

`test/series.test.ts` (the rules, the words, the store, the views and text surfaces) and `test/series-sim.test.ts` (the real SeriesBook and TaskRunner on the simulated Paseo, days on a fast clock: one run per slot for three days, a hang across a slot, a plugin restart and a daemon restart mid-run, retries before and after the next slot, downtime inside and outside the grace, quiet when healthy). `scripts/sim/seed-series.ts` lays down the screenshots' scene in the isolated daemon (`SERIES_MODE=before|after`).
