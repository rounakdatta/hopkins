# Testing hopkins

Two layers.

- **Unit tests** cover everything that has to be exactly right and can be checked without Paseo.
- **End-to-end checks** run against a real, isolated Paseo daemon, so the plugin is compiled, loaded and driven exactly as Paseo does it.

## Unit tests

```sh
npm install
npm run check   # tsc + vitest
```

| Suite | What it proves |
|---|---|
| `time` | Wall-clock ↔ instant across DST gaps and overlaps (New York, Berlin, Lord Howe's half hour); a year of hourly round trips |
| `recurrence` | Daily / weekly / every N / monthly (31st clamps, last day, nth weekday, missing fifth weekdays) / yearly (29 Feb); `until`; describing and parsing plain-English repeats |
| `when` | ISO, absolute ISO, durations, day words, bare hours ("at 7" means the next 7 that is still ahead); vague phrases come back as concrete options; past times are refused with the current time |
| `reminders` | The lifecycle: idempotent create, snooze, done vs dropped on repeats, forget, missed occurrences after downtime, counted repeats, important re-pings; crash-safe storage; no reminder text in the journal |
| `delivery` | Against a fake conversation that can be busy, fail or go unread: one-at-a-time sends, merging, waiting instead of interrupting, retry with back-off, catch-up after downtime, seen tracking, a single re-ping |
| `tools`, `mcp-server`, `cue` | What agents see and receive; the MCP protocol surface; that every prompt hopkins writes is recognised by the app's transformer |

| `supervisor` | Long runs on a simulated Paseo (`test/sim.ts`): scripted agents that work for hours, hang, ask, stop without a report, die, lose the daemon, hit a usage limit or an expired sign-in, on a clock that runs as fast as the test likes. It proves a ten-hour run is never failed; quiet, stalled (told once) and back; one run per task; a dead run picked up in its own conversation, once per death, with backoff and a clear failure after five; a usage limit waited out to its reset; a sign-in told at once and carried on once fixed; answers passed into the run; heavy runs capped; prerequisites told once per outage; pause, stop, nudge |

| `series`, `series-sim` | Recurring tasks: when each is due (several times a day, monthly, even intervals, `until`, DST), the words ("5 times a day", never a false "every 5 hours"), parsing; one run per time, late within the grace and skipped past it, one note for a long outage, single flight (a run still going skips the next time; a question does not; a pending retry gives way), count and until, pause, cancel (a run at work untouched), a run made but never started, restart-safe, idempotent create, the store keeping unknown fields and a series it cannot read; quiet when healthy (never a question or a failure); one row on Today, one card a day in Day/Week/Month, one basket card a day, one Runs entry, one line in list and the daily notes, the run's message naming its run. On the simulated Paseo with the real runner: three days of the five daily slots (15 runs, never two at once), a hang across a slot, a plugin restart and a daemon restart mid-run, retries only before the next slot, downtime inside and outside the grace, quiet when healthy |

| `tab-closer` | Closing done runs' tabs on the simulated Paseo: a done run closes after its report reached the user plus the grace, and not before (quiet hours hold it); needs-you, failed and working runs stay; a run the user typed into is theirs for good (even typed seconds after it started, or before a later message of hopkins's), while one hopkins nudged or passed an answer into still closes; a run in view is held for two minutes after; keepOpen and the off switch; Paseo labels, never names; a pending permission waits; earlier tries close as superseded (one the user typed into stays); a run picked up in place closes once; idempotent; restart-safe (no second close, a reopened run never closed again, a two-minute hold after a start); no run is ever loaded to read its messages |

| `bills` | Bills from a made-up feed, with the real store, reminders, queue and scheduler, day after day: one goes out when it arrives and again as its day nears and passes, once a day, never at night, never when just paid, and twice if unseen from the day before; paid, it closes once and says so once; done but unpaid it comes back once, dropped never; a feed that fails, is old, forgets a bill or sends one it cannot read closes nothing; restarts, a lost record and a late answer never make a second reminder; the words on every view; call days, importance and statuses of the user's own, and a feed refused whole for a status they give no meaning, never quoting it |

| `computers`, `elsewhere` | Tasks on other computers, on a simulated Paseo with several: finding one by name, the way there opened only while there is work, folders looked up over there; a run there from start to report, questions and answers, retries, limits and sign-ins; the computer going away before, during and after a run (it waits, is told once, never counted as stalled or failed, never run here instead) and back again; stopping a run while it is away; a series that skips what it was offline for; renames; a downgrade that neither runs nor loses them; a Paseo that has no other computers |

| `helper` | Chats on one computer using the hopkins on another, with everything real but Paseo: a helper with its local tools server, the line between the two, the other one's tools and store. What a chat there may see, change and have done (nothing of another computer's, however it asks); a line that drops, comes back or was never there, and what the chat is told each time; a call told twice done once; a second listener refused; the role known at a restart and changed while running, with what was kept still there |

| `sidebar`, `thread-key` | The hopkins row and Today on a main hopkins and none on a helper, a hopkins that does not answer asked again ever later, the run in view told to it; that the conversation's tools refuse in a turn hopkins began |

The delivery tests exercise `DeliveryQueue` through a `ThreadPort` interface. That port is the only part that touches Paseo, so it is what the end-to-end checks cover.

## End-to-end, on an isolated daemon

`scripts/` runs a second Paseo daemon with its own home (`.dev/home`), its own port (7791) and its own password. It has no relay, web UI or voice. Every inherited `PASEO_*` variable is stripped, so it never touches the daemon you use day to day, even when started from inside a Paseo session.

```sh
export HOPKINS_PASEO_BIN=/path/to/paseo-0.16.1/node_modules/.bin/paseo
scripts/dev-daemon.sh &                      # the isolated daemon
scripts/dev-paseo.sh plugin add "$PWD"       # install this checkout
scripts/dev-paseo.sh plugin logs hopkins
scripts/dev-paseo.sh plugin reload hopkins   # after a change
```

Before the first start, pin the port in `.dev/home/config.json`. A fresh home defaults to Paseo's usual port:

```json
{ "version": 1, "daemon": { "listen": "127.0.0.1:7791", "relay": { "enabled": false } }, "pluginsEnabled": true }
```

To see what would reach a phone, start the attention observer. It prints every `agent_attention_required` event with the notification's title and body:

```sh
source scripts/dev-env.sh && dev_env node scripts/e2e-observe.mjs /path/to/paseo-0.16.1
```

Test agents are real agents with your real provider setup, including any skills and tools they normally have. So give them one narrow instruction, and delete them afterwards:

```sh
scripts/dev-paseo.sh run --provider claude/claude-haiku-5-5 --mode bypassPermissions \
  "This is an automated test. Call the hopkins_remind tool once with text 'water the ferns' and when 'in 2m'. Do not use any other tool."
```

### Long runs, end to end, with fake agents

`scripts/sim/` runs an isolated Paseo 0.16.1 with a scripted fake agent as a provider (`fakeagent`, an ACP agent in plain Node: no tokens, about 60 MB a run) and hopkins installed from this checkout. Script time runs 60 times faster than real time. See `scripts/sim/README.md`.

```sh
cd scripts/sim
./daemon.sh start && ./paseo.sh plugin add "$PWD/fake-provider"
SEED=1 ./install-hopkins.sh        # hopkins with short thresholds and eight scripted tasks
SEED=1 SEED_SET=showcase ./install-hopkins.sh   # tasks that stay a while in each state, for screenshots
./daemon.sh restart                # the daemon dying under a run
./daemon.sh stop
```

Verified on 26 Nov 2026 (Paseo 0.16.1 daemon, 0.17.4 web app, desktop and phone sizes):

| Check | Result |
|---|---|
| A six-hour build (heavy, progress file) | worked throughout, never quiet; its card read "6 min in · last activity just now · phase: build and tests"; done, one run |
| A second heavy run with one allowed | "Queued: waiting for capacity (a heavy run is working)", started when the first finished |
| The agent's process dies mid-turn | picked up again in the same conversation after a minute; exactly one resume message, although Paseo reported that send as failed ("has no pending run") |
| The daemon restarts under a run | the run came back unloaded; hopkins read it as stopped without its turn ending and picked it up in place; done, one run |
| A usage limit at 11:13pm that resets at 11:17pm | waited; the resume arrived at 11:20:06, in the same conversation |
| A prerequisite missing (a file, then GPG locked) | "Needs you before it can start" with the step, one message; it started by itself once the file existed |
| A step that hangs | quiet at 1 minute, stalled at 2 (test thresholds), one note; Nudge from its card freed it |
| A question | Yes on the Today card (desktop), and typed words on the card (phone), each reached the run as the user's message |
| Pause from a card | the run's turn ended; the card moved to Coming up as Paused, out of the badge |
| hopkins restarted (plugin reinstalled) mid-runs | every run followed again; no run restarted |

### Closing done runs' tabs, end to end (30 Nov 2026)

Paseo 0.16.1 daemon, 0.18.1 web app (the apps the user runs), fake agents (`SEED_SET=tabs ./install-hopkins.sh`; `THREAD_MODEL=fakeagent/fake` gives hopkins a conversation the fake provider can host). Closing off first, then on with only a hopkins reload:

| Check | Result |
|---|---|
| Nine runs: done, done after a nudge, done on the second try, done after dying, needs-you, failed, working, typed into 4 s after it started, keepOpen; plus a chat of the user's in the same workspace | 11 tabs before; two minutes after the reload, exactly the four done tasks' five tabs closed (the first calendar try as superseded); 6 tabs after, on desktop and in the phone's tab sheet |
| The typed-into run | kept, logged "kept · yours", Runs: "You took it over · Drafted; …" |
| A closed run | still in Runs; a tap opens it with its history and "This agent is archived · Unarchive"; History's search finds it, marked Archived |
| A run in view as it finishes (desktop) | reports every 30 s; closed 2 min after the browser left, not a minute after its report |
| Phone size, drawer closed, a run in view | reports every 30 s |
| Four hopkins reloads | every run closed once (closed-runs.jsonl), the kept one never |
| The final build, closing on from the start (a 3-minute grace in that run, to photograph the tabs first) | the same outcome; the calendar row in Runs lists "Earlier tries: 1:20pm", which opens the closed first try with its history |

### What was verified (Paseo 0.16.1, 17 Nov 2026)

| Check | Result |
|---|---|
| Plugin compiles and starts; opens its own daemon connection | yes, connected ~0.4 s after start |
| hopkins creates its conversation and says hello | yes |
| Tools reach an agent with Paseo's tool injection **off** (the default) | yes, through hopkins's MCP server. Claude Code defers them, and the agent loads them with ToolSearch. |
| `hopkins_remind` from an agent: stored with the right source and scope | yes |
| Delivery at the due time | 10 s after due (15 s tick) |
| The finished turn raises an attention event with the message as its body | yes ("Agent finished" + the reminder) |
| A second reminder while the first is unread still raises an attention event | yes (`clearAgentAttention` before each delivery). The first was recorded as replaced unseen. |
| "done" in the conversation closes the right reminder | yes, with one follow-up question about the other open one |
| "snooze it 3 minutes" | yes, rescheduled to the exact time |
| A reminder that fell due while the daemon was stopped | delivered 9 s after the daemon came back |
| After the review fixes: tools through the stdio bridge, with the conversation in normal permission mode and only its own tools pre-approved | an agent set a reminder through `mcp__hopkins__hopkins_remind` without a tool search; it was delivered; "done" in the conversation closed it with no permission prompt |
| "send me an evening recap every day at 16:31", said to the conversation | set through `hopkins_recaps`; the recap arrived at 16:31 |
| Backfill over 3 days of real history (35 conversations, Haiku through an Anthropic-compatible gateway) | 93 s; 7 suggestions, every one a real open item. One malformed JSON reply was skipped, so replies are now retried once. |

`scripts/backfill-preview.ts` runs the history pipeline outside Paseo and writes a report of what would be suggested. It is the quickest way to judge the prompts on your own data:

```sh
HOPKINS_LLM_BASE_URL=https://api.anthropic.com HOPKINS_LLM_API_KEY=... \
  npx tsx scripts/backfill-preview.ts --days 3 --tz Asia/Kolkata --out /tmp/preview.md
```

Not covered here: an actual phone push. That needs a paired app, and the isolated daemon has none. The attention event above is the input Paseo turns into the push.
