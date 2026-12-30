# One hopkins for all your computers

Status: 0.7.0 (30 Dec 2026). Builds on 0.5 (the supervisor) and 0.5.2 (recurring tasks).

Paseo connects computers to each other (`paseo host add`, or the app's own list of hosts). hopkins used to know only the one it runs on: a job that had to happen on another machine needed a second hopkins there, or that machine's own schedule, each with its own screen, its own words and nobody comparing the two. Now **one hopkins keeps everything, each task says which computer it runs on, and the chats on every computer can use it**.

## What it feels like

*"Every day at 1:30am and 9:30am, on heron, refresh the cloud logins."* The agent sets one task with `computer: "heron"`. At 1:30 a run starts on heron, in heron's folder, with heron's sign-ins and tools, as a tab in heron's workspace. Its card in hopkins looks like any other, with a small **heron** on it. Its question arrives in the hopkins conversation, your answer goes into the run over there, and a tap opens the run on heron.

If heron is asleep at 1:30, the card says *Waiting for heron*. When it wakes, the run starts by itself.

And in a chat on heron: *"remind me at 5 to send the invoice"*, *"every evening, tidy the downloads"*. It is set as it would be at home. The reminder comes in the one hopkins conversation (*set on heron*), and the tidying runs on heron. No second list, no second Today, no second voice.

## The rules

1. **Nothing meant for one computer ever runs on another.** Not when it is offline, not after a restart, not with an older hopkins (below). It waits, or it is told as not done.
2. **A computer out of reach proves nothing.** Its runs are not called stalled, dead or failed. They are *waiting for heron* until it can be asked.
3. **No news is said once.** A computer gone for 45 seconds shows on the cards (a reconnect is not news). After 15 minutes you are told once, with everything that waits for it. Its return is not told: the reports are.
4. **You can always decide without it.** Stop and cancel work while it is away: hopkins ends the run there when it is back. An answer needs the run, so while its computer is away the card keeps your words and says why.
5. **It is the same task.** Retries, usage limits, sign-ins, quiet hours, closing tabs, one run at a time: the supervisor makes no exception for a run elsewhere.
6. **A computer sees and does only what is its own** (below). Letting its chats use hopkins gives it nothing of the others.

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

## The chats on another computer

A chat gets hopkins's tools from the plugin on its own computer, so hopkins is installed there too, as a **helper**: it keeps nothing, starts nothing and has no conversation. Its tools pass each call on to the hopkins that does (the **main** one), and hand back the answer.

It takes a yes on both sides, each in hopkins's own settings under *More than one computer*:

- on heron, *Use the hopkins on another computer*. From then on it is a helper;
- on the main one, *Chats on heron*. From then on it listens to them.

**The main one listens; the helper never calls out.** Often only one of two computers can reach the other (a laptop reaches a server, not the other way round), and a helper that called out would need the main one's address and password. So the main one subscribes, over the way Paseo already holds open, to the helper's calls (`callsWatch`), does each, and answers it (`callAnswerRpc`). When the line drops, a call waits ten seconds for it to come back. Then the chat is told what is known, and no more: *nothing was set* when nobody can have heard it, *it may have been done, look first* when somebody did. Told twice, a call is done once: it keeps its id, and the main one remembers the last 200. One that was started again in between remembers none, so it is not told a second time, and the chat hears that it may have been done.

**What a computer may do.** Which computer asks is known from the line a call came by, never from what the call says; and Paseo lets no computer in that answers with another identity than the one it was added with.

| A chat on heron | |
|---|---|
| sees and changes | reminders set on heron, and tasks that run on heron, whoever set them |
| has done | tasks on heron, in folders there |
| cannot | see or change anything else, name another computer, answer, stop, pause or resume a run, set an *until* reminder, or use the recaps, Noticed and the look into history |

So a computer that is broken into, or an agent there that was talked into something, can fill hopkins with at most 200 open things of its own computer's, at sixty calls a minute and a thousand a day. What it closes has room of its own, so nothing kept for another computer is pushed out by it, and nothing it sends is long enough to hold hopkins up. It can read nothing kept for another one, and have nothing done there. The text of a reminder set there does reach the hopkins conversation, quoted as data, like any reminder's. In a turn that hopkins itself began (a reminder arriving, a report) that conversation's tools refuse to work until you write, so no text can use them as it arrives. What this does not rule out: in a turn you begin later, the agent has still read that text, and there only its instructions tell it that quoted words are not orders.

**One app.** Paseo draws one hopkins row for all your computers, from the one you are looking at. A helper takes its row and its Today away, so there is only the main one's. A run you read on heron is not closed under you: the helper passes on what is in view.

**Changing it** takes hold at once, both ways, without a restart (`server/roles.ts`). What heron's hopkins kept before stays in its folder, untouched and not running, and the settings say how much; it goes on when you switch back.

`server/relay.ts` is the helper's end of the line, `server/callers.ts` the main one's, `shared/calls.ts` what is said on it, and `from` in `server/tools.ts` the table above.

## An older hopkins

Tasks for other computers are kept under a key of their own (`elsewhere`) in `state.json`. An older version keeps it untouched and does not run what is in it. Left in the ordinary list, a downgrade would run them on the wrong machine.

## Not done

- **A tab in view on a computer without a helper.** The app tells the hopkins of the computer it shows, so without one there a finished run closes on time even while you read it. A message brings its tab back.
- **Noticing** reads the chats of hopkins's own computer only: what you type on another one stays there.
- **Folders, progress files, commits and checks (`gpg`, `net:`) of another computer** are not looked at. A task that names them is watched by what its conversation shows, and what it needs is checked by its own run.
- **How busy another computer is.** Each has room of its own (two heavy runs here do not hold one back there), but only its runs are counted: its load and memory are not asked.

## Proof

`test/elsewhere.test.ts` and `test/computers.test.ts` run several computers on the simulated Paseo: drops, returns, renames, restarts on either side, downgrades. `test/helper.test.ts` joins a helper to a main hopkins, everything real but Paseo: each rule in the table, a dropped line, a call told twice or to one that has forgotten it, a flood of calls, pages of text, a change of role under open chats.

`scripts/sim/two-runs.mjs` and `two-chats.mjs` do both for real, with two isolated Paseos, linked, and scripted fake agents. The first starts runs over there, restarts hopkins under one, kills the other computer under two, and types into one. The second lets a chat there set, list and run things, kills each computer in turn, and changes the settings while everything runs. All of it holds on Paseo 0.16.1 and 0.22.4 (27 and 24 checks, 30 Dec 2026).

Times there, on a slow machine with other work to do: a chat's call to the other computer and back takes a third of a second to a second, most of it the start of a new process for each. In a chat that is open it takes one round trip of Paseo's own connection and nothing on top (over Paseo's public relay: 366 ms for the call, 364 for Paseo's bare answer), so where that connection is slow, a direct one is what helps. The two find each other 3 to 8 seconds after the switch. After a computer was down it takes 5 to 50 seconds: that is Paseo starting up and trying its connection again at growing intervals, and hopkins is back as soon as Paseo is.
