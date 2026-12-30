# hopkins

**A Paseo plugin that remembers what you asked to be reminded of, and brings it back at the right moment, in one conversation you can reply to.**

![The Today screen as a desk: check-ins and a run's question waiting on the table, two long runs in the machine, and what got done today in the basket](assets/01-desk.png)

Say *"remind me to call Ma on Sunday at 10"* to any agent in [Paseo](https://paseo.sh). On Sunday at 10 a conversation called **hopkins** says *"Call Ma. You'd said Sunday morning."*, and your phone buzzes. Answer right there: *"done"*, *"snooze an hour"*, *"move it to 6"*.

It can also get things **done** at a time: *"today at 8pm, do my web check-in, and make sure the passport number and date of birth match"*. At 8pm hopkins starts an agent with your usual setup to do it, and tells you how it went. A repeating reminder can be a **check-in** that asks *"Had some fruit today?"* with **Yes** and **Not today**, or how you feel with a mood slider, and keeps every answer. And a reminder can **stop by itself**: *"remind me to go to bed at 11 until I'm waking up by 7:30"* checks your sleep data each morning and stops once it has held a week. Give it an address that lists your **bills**, and each one stays with you until it is paid.

Have more than one computer connected to Paseo? **One hopkins looks after all of them**: *"every morning at 7, on the studio Mac, pull the footage"* runs there, and is shown and told here. The chats on the Mac can use it too.

hopkins is built around a few rules:

- **It asks once instead of guessing.** *"remind me to renew the passport"* gets *"Saturday at 11, or Monday at 9?"*. A date and a time make a reminder far more likely to work than a vague "later".
- **It never loses a reminder.** Reminders that fall due while Paseo is down arrive when it's back, marked late. A busy conversation is never interrupted. Two reminders in a row both buzz.
- **It speaks briefly, and rarely.** Each message leads with the point and fits in a phone notification. Important reminders ping once more if you haven't seen them; nothing else nags.
- **You can always see what it has scheduled, and what got done.** The **Today** screen is a desk: what's waiting on you and what's coming lie on the table, what hopkins is working on turns in the machine, and what got done lands in the basket. Week and Month show the same across more days, and **Runs** lists every run hopkins started, what needs you first.

## How it works

```
any agent (Claude, Codex, OpenCode …)
  └─ hopkins tools: remind · reminders · change · close
hopkins plugin (inside the Paseo daemon)
  ├─ store       plain JSON in the daemon's data folder, written atomically
  ├─ scheduler   checks every 15 s; catches up after downtime
  ├─ tasks       starts an agent at the time you gave, watches it as long as it works, reads its report
  ├─ conditions  a daily read-only check behind reminders that stop by themselves
  ├─ bills       asks your feed what is to pay and what is paid
  └─ delivery    writes the reminder into the hopkins conversation → Paseo pushes it
hopkins conversation   one agent that turns due reminders into short messages
                       and handles your replies
Today screen           a desk: the table (what needs you, what's coming, Noticed) · the machine
                       (what's running) · the basket (what got done) · Day, Week, Month and Runs;
                       the sidebar badge counts what needs you
```

- **Every agent gets four tools:** `hopkins_remind`, `hopkins_reminders`, `hopkins_change_reminder` and `hopkins_close_reminder`. They work from personal and work agents alike. A folder you mark as work tags its reminders `work`.
  - They are served by a small MCP server hopkins runs on localhost. Each Claude, Codex or OpenCode session reaches it through a tiny stdio bridge added as the session opens. No secret goes on a command line, and open sessions keep working across plugin restarts.
  - Only the hopkins conversation can answer, stop, pause or resume a run. Naming it proves nothing, since its name and id are public: its own bridge carries a key, in its environment, that no other agent's bridge has.
  - Paseo's own tool injection is off by default, and turning it on would hand every agent Paseo's whole toolset. hopkins's server needs neither.
- **Reminder lifecycles run in code, not in the model.** That covers due times, repeats, snoozes and catch-up. The model only turns your words into a structured call, and a due reminder into a sentence.
- **Repeats keep their wall-clock time across daylight-saving changes.** They can be daily, weekly, every N weeks, monthly on a date, the first or last weekday of the month, or yearly, with an optional end date or count.
- **Paseo has no plugin API for custom push notifications.** So hopkins delivers by finishing a turn in its own conversation, which makes Paseo push "Agent finished" with the message. Before each delivery hopkins clears that conversation's unread flag, so every reminder pushes.

## Noticing, and your history

Some things never get said as "remind me". You tell an agent "I'll send the deck Friday", or a note says the CI key expires on 3 January. hopkins can find these:

- **As you go.** When a conversation goes quiet, hopkins reads what *you* typed since it last looked, plus the agent's last hand-off. A small model looks for open loops. This happens at most every half hour.
- **Your history, once.** "Look through history" on the Today screen reads Claude Code's past conversations and the memory notes it keeps. It finds open loops in each conversation, then reviews them all against your notes, which are the most current record of what is done. Finished and stale things are dropped.

Either way they land under **Noticed** on Today, each with where it came from and a suggested time. **Review** walks through them one at a time: **Remind me** at the suggested time, **Another time**, **Already done**, **Not needed** or **Skip**, and **Undo** takes the last one back. On a keyboard: Enter, T, D, X, S and U. Nothing becomes a reminder without your tap, and nothing you set aside is suggested again.

Noticing needs a model.

- It works with any Anthropic Messages endpoint. Haiku is plenty, and you choose the model in settings.
- The key and its endpoint live together on the daemon host, never in settings: every connected app can edit settings, and the key is only ever sent to the endpoint stored with it. Either put them in a file:

  ```sh
  printf '%s\n%s\n' "$YOUR_KEY" "https://api.anthropic.com" > "$PASEO_HOME/plugin-data/hopkins/llm-key"
  chmod 600 "$PASEO_HOME/plugin-data/hopkins/llm-key"
  ```

  or set `HOPKINS_LLM_API_KEY` (and optionally `HOPKINS_LLM_BASE_URL`) in the daemon's environment.

## Install

hopkins needs **Paseo 0.16.1 or later**.

```sh
paseo plugin add github:rounakdatta/hopkins
```

Then open **Settings → Plugins → hopkins** to set your time zone and work folders. On first start hopkins creates its conversation and says hello.

## Using it

| You say (to any agent) | hopkins does |
|---|---|
| remind me to water the ferns tomorrow at 9 | sets it; confirms "Reminder set: water the ferns — tomorrow 9am." |
| remind me to renew the passport | asks once: two or three concrete times |
| remind me about the standup notes every weekday at 9:30 | a repeating reminder |
| this is important, remind me to sign the lease at 5 | pings once more if unseen after 30 minutes |
| someday remind me to learn the guitar | keeps it on the list with no time |
| what reminders do I have this week? | lists them |
| move the passport one to Monday 6pm | reschedules it |
| today at 8pm, do my web check-in; check the passport number and date of birth on the ticket | at 8pm starts an agent to do it, then tells you it is done, that it did not work, or the one thing it needs from you |
| refresh my cloud logins every day at 1am, 6am, 11am, 4pm and 9pm | one recurring task: a run at each time (never two at once), one row on Today: *5 times a day · last run 11am: all healthy* |
| tonight at 11, on heron, back up the photo library | the run starts on heron (another computer connected to this Paseo), in heron's folders; its card here says *heron* |
| remind me to go to bed at 11 every night until I'm waking up by 7:30 | confirms the rule once ("I'll check your sleep data at 9am; it stops after 7 days in a row"), checks quietly each morning, and tells you when it stops |
| remind me to have some fruit every day at 1pm | a check-in: at 1pm it asks "Had some fruit today?" with **Yes** and **Not today**, and keeps every answer |
| check in on my mood every night at 9:30 | asks how you feel, with a slider that speaks in words (Rough, Low, Okay, Good, Great) |
| yes, had an apple / honestly pretty low today | records the answer to today's check-in |

When a reminder arrives, reply in the hopkins conversation with "done", "snooze 1h", "tomorrow 9" or "drop it". You can also use the buttons on the Today screen.

**Tasks.** The agent you ask writes a complete brief (it is the only thing the task's agent sees), and asks you first for anything it cannot find. At the time, an agent works from that brief, as a tab in its folder's workspace named after the task (a retry says which try it is), so History and Paseo's search find it by the task's words. It ends with a short report; without one, hopkins asks it once how it went, then says "have a look" rather than "done". When it needs something only you have (a one-time code, a mismatch to decide), its question reaches you through hopkins, and you answer from wherever you are: on its Today card (Yes / No, or a few words), by replying in the hopkins conversation ("go", "yes", anything), or inside the run itself. hopkins passes the answer into the run as your own message and shows whether it got there. Only you answer: no other agent can answer, stop or pause a run for you, and a Yes from a card that showed an earlier question is not taken for the run's new one. A permission prompt is allowed or denied in the run itself. **Runs** lists every run hopkins started, newest first: what needs you, what is working, then the finished ones by day, each one tap from its conversation. Once a task is done and its report has reached you, its runs' tabs close by themselves a minute later (archived in Paseo, as the tab's own close does: nothing is deleted, Runs and History open it again, and a message typed into it brings its tab back). A task's earlier tries close with it, and Runs lists them under its row. A run that needs you, didn't work or is still at work stays open, and so does one you typed into: it is yours now, and Runs says "You took it over". A tab you are looking at is not closed under you, and a task created with `keepOpen` keeps its tab. A task due while hopkins was offline for longer than the grace period runs late only when that still makes sense (see below).

**Recurring tasks.** A task can repeat, in the same words as a reminder (*every weekday*, *on the 3rd of every month*), several times a day (`at: ["01:00","06:00","11:00","16:00","21:00"]`), or every N hours or minutes. One task stands for the series: Today shows one row at its next run (*4pm · cloud accounts auth refresh · 5 times a day · last run 11am: all healthy*), Runs one entry, the daily notes one line with its times. Each time, hopkins starts a run that the supervisor follows like any task's. A time it was offline for runs late within 90 minutes and is skipped with a note after that; a time when the previous run is still going is skipped, visibly; never two runs at once, never one twice. Pause, resume, run now or stop repeating from its card. Optional, per task: *quiet when healthy* keeps a report that matches (say, one that starts with *all healthy*) on its row instead of messaging you. See [docs/design/recurring.md](docs/design/recurring.md).

**Other computers.** A task can run on any computer connected to this Paseo: name it, and the run starts there, with that computer's folders, sign-ins and tools. Everything else is as for any task: one row on Today, its question and report in the hopkins conversation, your answer passed into the run, one tap to open it over there. While that computer is offline the task waits for it (*Waiting for heron*), you are told once after 15 minutes, and it starts by itself when the computer is back; nothing meant for one computer ever runs on another. For that, hopkins is needed on one of them only. See [docs/design/computers.md](docs/design/computers.md).

**Chats on your other computers.** To set reminders and tasks from a chat on heron as well, install hopkins there too, and turn on two switches in its settings under *More than one computer*: on heron *Use the hopkins on another computer*, and on your main one *Chats on heron*. There is still one list, one Today and one conversation: heron's hopkins keeps nothing and passes on what its chats ask. They see only what was set there or runs there, and their tasks run on heron. The computer that keeps things must be the one that has the other among its hosts; the other needs no address or password for it.

**Check-ins.** A repeating reminder can ask: whether you did it (a habit), or how you feel (a mood). The question arrives in the hopkins conversation with a card under it: one tap for Yes or Not today, or a drag on the mood slider, and it is recorded. You can also just say it. hopkins keeps one answer per day it was due. Answer early (you had the fruit at 11), and today's is skipped. Today shows every check-in under **Rhythms**: the last two weeks as dots (filled for yes, a ring for not today, faint for no answer) or as mood bars, with an honest count of only the days it was due. Not today is never shown as a fault.

**Long runs.** A run may work for hours or days. There is no time limit: hopkins watches each run every minute (its turn, its background jobs, the last write to its transcript and its subagents', its progress file and commits when the task names them) and shows one line on its card: *3h 12m in · last activity 2 min ago · Phase 3: build and tests* (time at work: waiting on you, for a reset or for room does not count). A run with no sign of progress for 20 minutes is *quiet*; for an hour, *stalled*, and you are told once (Nudge, Pause or Stop are on its card). A task never has two runs at once: "run it now" and every retry first look whether an earlier run is still at work, and follow it instead. A run that dies without its report (the host restarted, its process was killed) is picked up again in its own conversation after a minute, with everything it knew and a note to check the real state of anything with outside effects (a merge, a deploy, a payment) before repeating it; up to five times in a row, then it fails with the reasons. A usage limit is waited out until the reset it names, plus three minutes (twenty minutes of good work starts the counts in a row again, so a run of days can meet many limits); an expired sign-in is told at once with the step, and the run carries on by itself once sign-in works again (twice at most; after that, when you tap *I've signed in*). At most two heavy runs (builds, browsers, media) work at once, never more than the host's cores, and nothing new starts while the host is short of memory; a task waiting for room says so. A task can name what it needs before it starts (`gpg`, `net:<url>`, `file:<path>`, or a check of your own, below): when something is missing it waits as *needs you before it can start*, with the step, told once for every task waiting on it. Quiet hours hold news that can wait (a task done, a run that stalled) and send it as one note when they end; a question or a real failure still comes at once. While anything runs, a short note on each run comes every two hours, never at night.

**Tasks that fail.** hopkins says what happened, and tries again when that could work, at a time chosen from why it failed. The agent's own advice comes first ("the site is down: in 20 minutes"; "the window opens at 10:45"; "only you can fix this: no"). Then a small model weighs the failure, and finally a plain rule. There are at most three tries; a run that may still be going, or one waiting for your answer, is never retried; and nothing runs after a deadline you gave. A task due while hopkins was offline runs late only before its deadline, or when the model judges a late run harmless; otherwise it waits for "run it now".

**Reminders that stop by themselves.** The rule is made concrete when you set it: what to look at, when each day, and how many days in a row. Each day's check is read-only and answers yes, no or "could not tell"; a day it could not tell neither breaks nor extends the streak, and a second check on the same day replaces the first. You hear about it when it stops, or if it could not check for three days running; never on an ordinary day.

**Bills.** hopkins can read your bills from a **feed**: an address of yours that lists them as JSON and says which are paid (a script over your bank's data, a finance app's API; the format is in [docs/bills.md](docs/bills.md)). Each one to pay is a reminder with its amount and day on it: *pay the Kestrel card bill · ₹4,250 · due Thursday*. It goes out when the bill arrives, comes back three days before it is due, the day before, on the day and each day it is late (the days are settings), and stays under **Needs you** until the payment shows, when it closes by itself. What each status in the feed means is a setting too, so a feed can keep its own words. Mark one done that never shows as paid, and it comes back once to say so. A feed that stops answering closes nothing, and Today says so. No model takes part: what the feed does not say is never guessed.

## Settings

| Setting | Default | |
|---|---|---|
| Time zone | the host's | IANA name, e.g. `Asia/Kolkata` |
| Work folders | `~/work` | agents under these folders tag reminders `work` |
| Morning / evening | 09:00 / 19:00 | used for "tomorrow" (no time), "morning", "tonight" |
| Clock | 12h | how times are written |
| Re-ping important after | 30 min | at most once |
| Conversation model | `claude/claude-sonnet-5-5` | the voice of hopkins |
| Task model, mode, thinking | `claude`, your default mode, the provider's default | the agents that do tasks |
| Personal folder | the asking conversation's folder | where personal tasks run (your files, notes and memory); work tasks run in the first work folder |
| Task grace | 180 min | how late a task may still start on its own after hopkins was offline |
| Quiet / stalled after | 20 min / 60 min | no sign of progress for this long; runs have no time limit (a task may declare one) |
| Resumes | 5 | a run that dies is picked up again this many times in a row before its task fails |
| Heavy runs at once / all runs | 2 / no limit | never more heavy runs than the host's cores (set the cores if the host reports more than it has) |
| Busy host | load 2 per core, 10% memory free | no new start while over these (a busy host holds a start at most 45 minutes) |
| Quiet hours | off | e.g. 23:00 to 07:30: news that can wait is sent as one note when they end |
| Progress note | every 2 h | while anything runs, never at night; 0 for none |
| Close done runs' tabs | on, 1 minute after the report reaches you | archived in Paseo, never deleted; Runs and History still open them. Runs that need you, didn't work, or that you typed into stay open |
| Archive finished runs | after 14 days | archived in Paseo, never deleted; Runs still opens them |
| Bills feed | none | an address that lists your bills ([docs/bills.md](docs/bills.md)), asked every 15 minutes |
| Bills come back | 3, 1 and 0 days before they're due, and each day late | in the morning; a bill also goes out when it arrives |
| Bills important from | the day before | one more ping if unseen, and from then on Later never sleeps through a call |
| Bill statuses | the six in [docs/bills.md](docs/bills.md) | what each status the feed sends means: `pay`, `check`, `list`, `done` or `dropped`; a feed that sends any other is refused |
| Check model | the task model | the daily checks behind "until" reminders (a lighter model is plenty) |
| Paused | off | hold deliveries; they arrive when resumed |
| Use the hopkins on another computer | off | for a second computer: its chats use your main hopkins, and this one keeps nothing |
| Chats on *(each connected computer)* | off | they may set reminders and tasks with this hopkins |

Checks a task can name besides `gpg`, `net:` and `file:` live in `checks.json` in hopkins's data folder, on the host only (settings can be changed by any connected app, so they never hold commands): `{ "nextcloud": { "run": "<a shell command that exits 0 when it is fine>", "fix": "<what you do when it is not>" } }`. An entry for a built-in name only changes the step you are told.

## Privacy

- **Reminders stay on your machine,** in `$PASEO_HOME/plugin-data/hopkins/`: files `0600`, folder `0700`. What finished work no longer needs in the state file moves to `archive/` in the same folder, append-only, nothing deleted: a task's brief three days after it finished, a message's text three days after it went out, and tasks past the last hundred finished. Text leaves the machine only through the models you chose:
  - the hopkins conversation's model sees the reminders it writes about, and a task's agent sees its brief;
  - with a model key set, that model sees what noticing reads (what you typed), the one-time import's excerpts, and a failed task's description, the start of its brief and the failure (to decide a retry).
- **Watching runs only reads.** hopkins reads the times of a Claude Code run's session files and the last part of its own, a progress file or repository the task names (`git log -1`), and the host's load and memory. A task's checks run before it starts: `gpg` asks the local GPG agent, `net:<url>` sends a HEAD request to that address, and checks of your own run the shell commands you wrote into `checks.json` on the host.
- **The bills feed is only asked.** hopkins sends that address a plain request for the list and nothing else. What it answers stays in the state file; the hopkins conversation's model sees a bill's name, amount and day when it writes about it.
- **Logs never contain reminder text.** Paseo copies plugin output into the daemon log, so hopkins logs only ids, counts and states. The event journal records transitions, not content.
- **Other computers are reached through Paseo.** hopkins opens no port and keeps no password of its own: it goes through the connection your Paseo already has, only to computers it has a task on or whose chats you let use it, and only to start, follow and close that task's runs and to answer those chats. A chat on another computer never sees what was set or runs anywhere else.
- **Tasks act for you, and only when you asked.** A task's agent runs at the time you gave, in your usual setup and permission mode, from the brief written when you asked. It is told to stop and ask before anything that costs money, needs a code, or does not match, and hopkins never reports a task done unless its agent said so. Checks behind "until" reminders are read-only.
- **The hopkins conversation runs in a normal permission mode.** Only its own reminder tools are pre-approved. Reminder text and titles are treated as data, so even a planted instruction would have to ask before touching a shell or a file.

## Development

```sh
npm install
npm run check      # type check + tests
```

- **Unit tests** cover the parts that must be exactly right:
  - time zones and daylight saving
  - repeat rules
  - parsing "when"
  - the store's crash safety
  - the delivery state machine, against a fake conversation that can be busy, fail, or go unread
- **End-to-end tests** run against a separate, throwaway Paseo daemon. They never touch your real one. See [docs/testing.md](docs/testing.md).

## License

MIT
