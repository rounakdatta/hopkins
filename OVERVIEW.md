hopkins is a reminders companion for Paseo. Tell any agent "remind me to call the bank at 5", "remind me to have some fruit every day at 1pm" or "at 8pm, do my web check-in". hopkins brings it back at that moment in one Paseo conversation called hopkins, and that conversation's message is what Paseo pushes to your phone.

## What it does

- **Reminders.** One-off, repeating (daily, weekdays, every N weeks, monthly on a date or weekday, yearly), important (one more nudge if unopened) and someday ideas. Reply in the hopkins conversation with "done", "snooze 1h" or "move it to 6pm", or use the Today screen.
- **Check-ins.** A repeating reminder can ask whether you did it, with **Yes** and **Not today**, or how you feel, with a mood slider that uses words (Rough, Low, Okay, Good, Great). Answer on a card in the hopkins conversation, on Today, or in words. hopkins keeps one answer per day it was due and shows the last two weeks under Rhythms.
- **Tasks.** "At 8pm, do my web check-in." At that time hopkins starts an agent from a brief written by the agent you asked, follows it, and tells you how it went.
  - A task can repeat: daily, weekdays, monthly on a date, several times a day ("at 1am, 6am, 11am, 4pm and 9pm"), or every N hours. It is one row on Today ("5 times a day · last run 11am: all healthy"), one entry in Runs and one line in the daily notes. Never two runs at once: a time while the previous run is still going is skipped with a note, and so is one hopkins was offline for (within 90 minutes it runs late). Optionally, a healthy report is only kept on the row, not sent.
  - A task can run on another computer connected to your Paseo ("tonight at 11, on heron, back up the photos"). It starts there, waits for that computer while it is offline, and is shown and told here like any other. hopkins is needed on one computer only.
  - The chats on your other computers can use the same hopkins: install it there too and turn on *Use the hopkins on another computer*. That one keeps nothing; its chats' reminders arrive in your one conversation, and their tasks run on their own computer. They never see what belongs to another one.
  - Each run is a tab in its folder's workspace, named after its task; Runs (a tab in hopkins, beside Day, Week and Month) lists every run, what needs you first, one tap from each.
  - A done task's tabs close by themselves a minute after its report reaches you (archived, never deleted; Runs and History open them again). What needs you, didn't work, is at work, or that you typed into stays open.
  - Runs may work for hours or days, with no time limit: each card says how its run is doing (*3h 12m in · last activity 2 min ago · phase: tests*), and a run that goes quiet or stalls says so. A task never has two runs at once. A run that dies (a restart, a crash) is picked up again in its own conversation; a usage limit is waited out until its reset; an expired sign-in or a missing prerequisite (GPG locked, a site down) is told at once, with the step, and the task carries on by itself once it is fixed.
  - Answer a run's question on its Today card (Yes, No, or a few words) or by replying in the hopkins conversation; hopkins passes it into the run as your message. Pause, resume, nudge or stop a run from its card.
  - Heavy runs (builds, browsers, media) are limited to a few at once, and none starts while the host is short of memory. Quiet hours hold news that can wait for one morning note.
  - When a task fails, hopkins tries again only when that could work, at a time chosen from why it failed: first the agent's own advice, then a model's judgement, then a fixed rule.
  - It makes at most three tries, never retries past a deadline you gave, and never retries a run that is waiting for your answer.
- **Repeats that stop by themselves.** "Remind me to go to bed at 11 until I'm up by 7:30 for a week." An agent checks the rule once a day and is told only to read. The reminder stops once the rule has held for the chosen number of days in a row.
- **Bills.** Optional, and needs a feed: an address of yours that lists your bills as JSON and says which are paid (see Setup). Each one to pay stays under Needs you with its amount and day, comes back as that day nears, and closes by itself once the payment shows.
- **Noticing.** Optional, and needs a model key (see Setup).
  - When a conversation goes quiet, hopkins can look at what you typed for things you meant to do ("I'll send the deck Friday").
  - Once, on request, it can read your past Claude Code conversations.
  - Findings wait under Noticed for you to keep or drop, and nothing is scheduled without your tap.
- **Daily notes.** An optional morning note of what is due, and an evening recap.

## The Today screen

hopkins has one row in the sidebar. It opens Today, laid out as a desk:

- a headline that says what needs you and what comes next;
- the table: what's waiting on you, answerable right on its card (a check-in, or a run's question: Yes, No or a few words), what's coming, and the Noticed pile, which you review one item at a time with undo;
- the machine: the runs at work, each on its own coloured card that says how long it has worked, when it last showed life and its phase;
- the basket: what got done today, each card with how it went and, for a task, what its run cost in tokens;
- your Rhythms.

Tap a card to pick it up and see everything about it; a run's card can pause, nudge or stop it. Week and Month show how much got done, is running and is coming across more days, and what each day's tasks cost. Runs lists every run hopkins started: what needs you first, then what is working, then the finished ones by day. Today follows a task as it changes: answer a task in its run and it leaves Needs you at once. The sidebar badge counts what needs you.

## Setup

- **Paseo:** 0.16.1 or later, on the daemon and in each app.
- **Reminders, check-ins and tasks** work without setup.
  - The hopkins conversation uses the model set in settings.
  - Tasks use the provider, mode and folder set in settings. The mode defaults to the provider's own default.
- **Bills** need a feed: put its address in settings. Its format is in `docs/bills.md` in the repository. hopkins talks to no bank itself.
- **The model features** use a small model through an Anthropic-compatible API: noticing, the history import and retry decisions.
  - Put an API key on the first line of `llm-key` in the plugin's data folder, and optionally an endpoint URL on the second line.
  - Without a key, noticing and the import stay off, and retries follow the fixed rule.

## Data and permissions

- **Storage.** Reminders, answers, tasks and suggestions are stored as JSON in the plugin's data folder on the daemon host. Finished work moves to append-only files in its `archive/` folder (a task's brief three days after it finished, a message's text three days after it went out); nothing is deleted.
- **The hopkins conversation.** It is an agent run by your chosen provider, so that provider receives everything hopkins sends to it as messages: due reminders, check-in questions, task outcomes and recaps. It may use hopkins's own tools without asking; anything else needs your approval.
- **Tools for your other agents.**
  - hopkins runs an MCP server on localhost, protected by a token in a file only you can read.
  - It adds a small stdio bridge to new Claude Code, Codex and OpenCode sessions, so they can set and change reminders. The bridge is a script hopkins writes into its data folder.
  - Only the hopkins conversation's bridge carries the key that lets it answer, stop, pause or resume a run. Another agent that names the conversation is refused those.
- **Tasks.** They start agents (tabs in the folder's workspace) with the provider, mode and folder in your settings. Those agents act with the permissions that mode grants, so choose a mode you trust for unattended work.
  - hopkins writes into a run only to carry it on: a note when it picks the run up again after a restart, a crash, a usage limit or a sign-in; one question when the run stops without its report; and your answers and nudges.
  - It archives a done task's run tabs a minute after the report reaches you, and finished runs after 14 days (both are settings). Paseo keeps them; nothing is deleted.
- **Watching runs.** To tell how a run is doing, hopkins only reads: the times of a Claude Code run's session files under `~/.claude/projects` (its own and its subagents') and the last part of its own; a progress file the task names; the newest commit of a repository the task names (`git log -1`); and the host's load and free memory.
- **Checks before a task starts.** A task can name what it needs. `gpg` asks the local GPG agent whether a key is unlocked (`gpg-connect-agent`), `net:<url>` sends a HEAD request to that address, and `file:<path>` looks whether it exists. Checks of your own are shell commands you write into `checks.json` in hopkins's data folder on the host; settings, which any connected app can change, never hold commands.
- **The model API.** These are the only things hopkins sends to it:
  - **Noticing:** the text you typed in a conversation since hopkins last read it, plus the agent's last reply.
  - **The one-time history import:** excerpts of your past Claude Code conversations and the memory notes under `~/.claude/projects`.
  - **Retry decisions:** the task's description, the start of its brief, and the failure.
- **Connections.** hopkins itself connects only to the Paseo daemon, its own localhost MCP server, the model API when a key is set, the bills feed when its address is set (a plain request for the list, every 15 minutes), and the addresses tasks name in `net:` checks. It does not download or install software.

## Limitations

- Paseo has no plugin API for notification actions, so you answer in the app, not from the notification.
- Times use the time zone in settings, or the host's.
- hopkins runs inside the daemon, so nothing is delivered while the daemon is down.
  - When the daemon comes back, hopkins catches up.
  - A task that was due then runs late only before its deadline, or when the model judges a late run harmless.
