# hopkins: one voice, one look

One page for every surface: Today (Day, Week, Month), Runs, settings, the check-in cards, and the
messages hopkins posts in its conversation. When two views disagree, this page decides. The
reference is the repeating reminder in **Coming up** (the "go to bed" row): a time on top, the
title, then one meta line with an icon and plain words.

## Words

- **Who speaks.** hopkins, lower case, even at the start of a sentence; or no one ("Done for now.").
  hopkins never says "I". The user is "you". ("them" only in prompts written for the model.)
- **One state, one phrase.** Something that waits on the user *needs you*: the section is
  "Needs you", the headline says "needs you", a card's status names what it needs ("Needs your
  answer", "Needs your sign-in", "Needs your OK"). Never "waiting on you", "asked you" or "waiting".
  A run at work is "Working on it"; quiet, stalled, waiting for a limit, queued and paused each have
  one short phrase, the same on Today and Runs. A failure is "Didn't work", never "Failed".
- **One verb per intent**, the same on the button, its toast and any hint that names it:
  Done / Done for now (a repeat) · Later (something that needs you now) · Move (something scheduled) ·
  Drop (not needed) · Stop (anything at work) · Cancel (anything not started) · Resume · Open the run ·
  Send (an answer). A hint names the button it means, word for word.
- **Time, one way.** "at 9am" today; "tomorrow at 9am", "Thursday at 9am", "Sat 14 Nov at 9am"
  further out; "since 11:13am" for something still going. Day words lower case inside a sentence,
  capitalised only at the start of a label ("Tomorrow", "Later today"). The clock follows the 12h/24h
  setting everywhere: the app never formats a time itself; the server sends labels.
- **Counts.** Digits in lists and badges; one to nine spelled out only in headlines ("Three things
  need you."). Plurals are right ("1 day", never "1 days"). A count of zero is not shown.
- **Quotes.** Curly “ ” in anything shown (labels, toasts); straight quotes only in text for the model.
- **Problems.** A screen that cannot load says: "hopkins isn't answering right now. It will catch
  up on its own; nothing is lost." An action that fails says: "Couldn't reach hopkins. Try again in a moment."
  Both in the meta style, never in a headline. Loading is a spinner labelled "Loading".
- **Sentence case** everywhere; section titles without punctuation; headlines are one sentence
  with a full stop.

## Look

| Token | Value | Use |
|---|---|---|
| `type.headline` | 22/28, 600, −0.2 | the one sentence at the top of a tab |
| `type.title` | 15/21, 400 | a row's title (600 only for a question to you) |
| `type.meta` | 13/18 | meta lines, notes, problems |
| `type.small` | 12/16 | the label above a title (600, tabular, +0.2 when it is a time), stamps |
| `type.section` | 13/18, 600, muted | section names |
| floor | 12 px | no text smaller, anywhere |
| `space` | 4 · 8 · 12 · 16 · 24 | every gap and padding |
| card | radius 12, border 1, padding 12, `shadow(1)` | `Paper`: anything you can pick up or act on |
| list | `Card` + `Rows`, radius 12, hairline dividers, no shadow | a read-only run of lines (Runs, Someday, the check-in record) |
| touch | 44 × 44 (hit area) | every control, `hitSlop` where the drawing is smaller |

**A row** is: label (time of day, or the state when there is no time) · title · `Mark` (icon 12 +
meta 13/18, muted). Today's cards, the day piles, Done today, Runs and the Noticed deck all use it.

**Icons mean one thing each:** `Repeat` repeats · `Smile` a mood check-in · `ListChecks` a yes/no
check-in · `Flag` important · `Tag`/"work" the work scope · `Clock` a time · `CircleAlert` needs
you · `KeyRound` a permission or sign-in · `Square` stop · `Sparkles` noticed by hopkins ·
`ReceiptText` a bill · `Target` what makes it close by itself.

**Colour.** Muted ink for meta; accent for "hopkins is doing it" and the one primary action;
warning for "needs you" and exceptions only. Light and dark come from the theme's colours, mixed,
never hard-coded.

**Motion.** Short (under a third of a second), never in the way of reading; with reduced motion,
nothing moves: hover and press included.
