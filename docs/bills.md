# Bills

Give hopkins an address that lists your bills, and each one you have to pay stays under **Needs you** until it is paid. It closes by itself once the payment shows.

hopkins talks to no bank. The address is the **feed** (Settings → Plugins → hopkins → Bills): anything that can read your bills and tell which are paid can serve it, such as a script over your bank's data or a finance app's API. hopkins asks it every quarter of an hour, and follows fixed rules: no model reads the feed or decides what is paid.

## The feed

A `GET` answered within ten seconds with:

```json
{
  "as_of": "2027-01-11T01:10:00Z",
  "payments_as_of": "2027-01-11T01:00:00Z",
  "bills": [
    {
      "id": "kestrel-2027-01",
      "name": "Kestrel card",
      "status": "due",
      "amount": 4250,
      "left": 4250,
      "currency": "INR",
      "statement_date": "2027-01-06",
      "due_date": "2027-01-26",
      "paid_on": ""
    }
  ]
}
```

| Field | |
|---|---|
| `as_of` | When the feed last read the bills. `null`: never. |
| `payments_as_of` | Payments made before this have been seen. `null`: the feed cannot say. |
| `id` | The bill's own, the same for as long as it is listed. The next bill of the same account has another. |
| `name` | As it reads in "pay the … bill", up to 100 characters. |
| `status` | One the settings give a meaning (below). |
| `amount` | What the bill comes to. |
| `left` | What is still to pay of it. |
| `currency` | Three letters (ISO 4217). |
| `statement_date`, `due_date`, `paid_on` | Calendar days, `2027-01-26`. `""`, or left out: none. |

| Status | Means | In hopkins |
|---|---|---|
| `upcoming` | No statement yet; `amount` is what it stands at. | `list`: only in the list |
| `due` | To pay. | `pay`: a reminder, *pay the Kestrel card bill* |
| `unseen` | Its statement should have come by now and has not; `amount` is an estimate, or 0. | `check`: a reminder, *check the Kestrel card bill* |
| `paid` | Paid. | `done`: closes as done |
| `settled` | Nothing to pay. | `done`: closes as done |
| `carried` | Never seen paid, and now part of the next bill. | `dropped`: closes as dropped |

**Statuses** (Settings → Plugins → hopkins → Bills) maps each status your feed sends to one of those five words, and starts with these six. So a feed can keep its own words: `open: pay, overdue: pay, cleared: done`. A status of your own reads by its amount and due day while it is open (*₹4,250 · due Thursday*), or as `unseen` does if it is one to check; closed, as paid when it has `paid_on` (and told, as `paid` is), else as nothing to pay.

List every bill to pay, however old, and keep a paid one for a month: hopkins only knows it is paid because the feed says so. Other fields are ignored.

An answer hopkins cannot read whole is refused whole, so one broken bill never goes missing quietly. A status the settings do not list makes it unreadable too. Either way Today names the field (`bills.1.status`), never what it held.

## The rules

**When it speaks.** A bill goes out when it arrives (or at your morning hour, if that is still to come), then in the morning three days before it is due, the day before, on the day, and each day it is late. From the day before it is important: one more ping if you have not opened it. Those days, whether it comes back once late, and the day it becomes important are settings (*Comes back*, *And each day it's late*, *Important from*). With late calls off, a call missed while hopkins was down is still made, once, even after the due day. It looks at the feed again right before a bill goes out, so one you have just paid is not called. The first late call waits until payments made on the due day would have shown.

**Later** puts it off as any reminder, with two exceptions. From the day it is important, no put-off sleeps through a call: the call ends it. And once it is late, a put-off holds only if you heard of it from that day on; if not, it is called each morning. A repeat you give it adds your times to these, and *Stop repeating* stops only the repeat: the bill is still to pay. Its card also offers its first day (*3 days before it's due*).

**Paid**, it closes, with one line in the hopkins conversation. Nothing is said about one you had already marked done. At night no card moves; the list stays fresh, and what the feed said is applied in the morning, even if the feed is down by then.

**Your word.** *Done* closes it at once. If a day's worth of payments then goes by and it is still not paid, it comes back, once, and says why; *Done* again is final. *Drop* is final the first time, and so is *Done* for a bill to check (its statement never came): no payment could show for it. Should it turn out to be one to pay after all, it is a new bill to pay.

**The feed's word.** If a paid bill is to pay again (a payment bounced), it comes back and says so. A bill the feed no longer lists stays as it is: silence is never taken for "paid".

**A feed in trouble** (it does not answer, answers something else, has not read the bills for a day and a half or seen payments for three) closes nothing, and the calls still come. After two hours Today says so; after a day the hopkins conversation does, once.

**The list.** Under the desk, *Bills* shows every bill to pay or to check, what is coming, and what was paid in the last month.

## Store and rollback

`state.json` gains one key, `bills`: for each reminder about a bill, the bill as last read, whether the feed has closed it, why it came back, and whether your *Done* was doubted once; and since when the feed is in trouble. The reminder's id is made from the bill's, so one bill can never have two, even if that key is lost. A bill is kept with its status as the feed wrote it; what that means is read from the settings each time, and one of the six they no longer list keeps its usual meaning. An older hopkins keeps the key as it is and the reminders as ordinary ones, which then close only by hand. With statuses of your own, 0.6.1 and earlier refuse the feed and start the key afresh; the reminders stay.
