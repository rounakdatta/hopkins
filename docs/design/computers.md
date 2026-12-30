# One hopkins for all your computers

Status: 0.7.0 (30 Dec 2026). Builds on 0.5 (the supervisor) and 0.5.2 (recurring tasks).

Paseo connects computers to each other (`paseo host add`, or the app's own list of hosts). hopkins used to know only the one it runs on: a job that had to happen on another machine needed a second hopkins there, or that machine's own schedule, each with its own screen, its own words and nobody comparing the two. Now **one hopkins keeps everything, and each task says which computer it runs on**.

## What it feels like

*"Every day at 1:30am and 9:30am, on heron, refresh the cloud logins."* The agent sets one task with `computer: "heron"`. At 1:30 a run starts on heron, in heron's folder, with heron's sign-ins and tools, as a tab in heron's workspace. Its card in hopkins looks like any other, with a small **heron** on it. Its question arrives in the hopkins conversation, your answer goes into the run over there, and a tap opens the run on heron.

If heron is asleep at 1:30, the card says *Waiting for heron*. When it wakes, the run starts by itself.

## The rules

1. **Nothing meant for one computer ever runs on another.** Not when it is offline, not after a restart, not with an older hopkins (below). It waits, or it is told as not done.
2. **A computer out of reach proves nothing.** Its runs are not called stalled, dead or failed. They are *waiting for heron* until it can be asked.
3. **No news is said once.** A computer gone for 45 seconds shows on the cards (a reconnect is not news). After 15 minutes you are told once, with everything that waits for it. Its return is not told: the reports are.
4. **You can always decide without it.** Stop and cancel work while it is away: hopkins ends the run there when it is back. An answer needs the run, so while its computer is away the card keeps your words and says why.
5. **It is the same task.** Retries, usage limits, sign-ins, quiet hours, closing tabs, one run at a time: the supervisor makes no exception for a run elsewhere.

## Which computer

`hopkins_task` takes `computer`: the name Paseo shows, in any case, or its id. `list` names the ones there are, and which are offline. A name nobody has, or two have, is refused with the names. Left out, it is hopkins's own computer.

A task keeps the computer's **id** and the name it had. The id decides; the name is only shown, and follows a rename. So a machine that is replaced and keeps its Paseo identity keeps its tasks.

`cwd` is a folder there. It is looked up when the task is set, so a typo is refused at once and not at 1:30am. `~` is that computer's home. Without a `cwd` it is the same folder as here under that home (`~/work` for a work task). While a computer is offline nobody can look: the task is taken, says so, and the folder is looked up when the run starts.

## How it gets there

hopkins adds no network, port, key or login. Paseo already holds a connection to each computer, and lets a client go through it (`createHostChannelTransport`). hopkins opens one such way per computer it has work on, and closes it when there is none.

| Question | Answer |
|---|---|
| Which computers are there? | `observeHosts()`: a snapshot, then every change. A Paseo that cannot say is asked once, and hopkins works as before with its own computer. |
| What does a run there tell? | `observeTimeline(agents)` streams the same turns, ends and permissions the plugin's hooks tell of runs here. It loads nothing. Only open tasks' runs are followed. |
| Is it still at work after a drop? | On reconnect, only that computer's runs are read again (`recover(on)`), then what waited starts at once. |
| How did its last turn end? | From Paseo's own record of the conversation: transcripts on another computer cannot be read from here. |

`server/computers.ts` holds the connections, `server/task-port.ts` is one computer's way to its runs, and the runner asks `portFor(task)`: null means *out of reach*, and every path through the supervisor has an answer to that.

## An older hopkins

Tasks for other computers are kept under a key of their own (`elsewhere`) in `state.json`. An older version keeps it untouched and does not run what is in it. Left in the ordinary list, a downgrade would run them on the wrong machine.

## Not done

- **A tab in view over there.** Apps tell the hopkins of the computer they show, so a finished run on another computer closes on time even while you read it. A message brings its tab back.
- **Folders, progress files, commits and checks (`gpg`, `net:`) of another computer** are not looked at. A task that names them is watched by what its conversation shows, and what it needs is checked by its own run.
- **How busy another computer is.** Each has room of its own (two heavy runs here do not hold one back there), but only its runs are counted: its load and memory are not asked.

## Proof

`test/elsewhere.test.ts` and `test/computers.test.ts` run several computers on the simulated Paseo: drops, returns, renames, restarts on either side, downgrades. `scripts/sim/two-computers.mjs` does it for real, with two isolated Paseos, linked, and scripted fake agents: it starts runs over there, restarts hopkins under one, kills the other computer under two, and types into one. On 30 Dec 2026 all of it held on Paseo 0.16.1 and on 0.22.4, and a run started there 1.8 s after *Run now*.
