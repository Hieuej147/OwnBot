# Routines

Run a bot on a schedule or when an event arrives. The worker processes routine jobs. Keep it running whenever you expect routines to fire.

## Create a routine

1. Open a bot’s **Routines** and add a routine. Give it a name and a prompt with a clear result, such as “Each weekday, summarize the open items in this chat.”
2. Choose a preset or **Custom cron**. For example, `0 9 * * 1-5` runs at 09:00 on weekdays in the selected timezone. Add another schedule when a routine needs more than one time.
3. In **Advanced**, set the timezone, start date, conversation, model, or thinking level when offered. The form starts with the account timezone when available.
4. Save and use **Run now** to test it. Check the routine’s recent runs and open the resulting thread.

Ask a bot for a one-time reminder in chat when you need a single run. The form displays one-time triggers created in chat. To change the time of one, create a new reminder.

## Choose where results go

| Destination | Setup |
| --- | --- |
| Direct conversation | Choose a target thread in the form, or let the routine use its own conversation. |
| Group | Add the routine in group settings and select the member bot that answers. |
| Messaging | Choose an eligible, reply-enabled binding as a notification target when offered. See [Messaging](messaging.md). |

A routine runs with its owner’s access. It follows the same tool and approval checks as other turns. An empty or `NO_RESPONSE` result can suppress a routine reply.

An agent can use `report_outcome` to finish quietly, include a short summary in the usual notification, or ask for a daily digest. Give the routine a criterion for each outcome in its instructions. A quiet report suppresses notifications for a successful run. Failure and approval alerts still follow the normal rules.

Digest reports reach the app in one daily notification per bot. The host can set the delivery hour in UTC with `ROUTINE_DIGEST_UTC_HOUR`. See [Configuration](configuration.md).

For work that needs your sign-off, the agent can request completion in an immediate report. Open **Needs you** to see completion proposals from all your chats and confirm the ones you have reviewed.

## Create tasks from a check-in

For a bot routine, choose **Use task check-in prompt** or write an instruction that tells the bot when to call `task_create`. Name the sources it should check and the follow-up that warrants a task. Started tasks appear in **Tasks → Active** with the routine name. A suggestion made with `start: false` appears in **Up next** until someone starts it.

Each task has its own chat with the assigned bot. A task that finishes its work is **Ready for review**. Choose **Mark as done** or reply in the chat with what to change. A failed run shows a short reason and a **Try again** button. Task alerts use the phone’s **Attention** notification setting.

A bot can continue a task over several days. If it needs to wait for an event or needs another run, the task shows the local wake time and what it plans to do next. Choose **Continue now** to wake it early, **Stop** to cancel the pending run, or reply to start a turn while it waits. After a timeout or host interruption, a new turn checks the work already done. The task asks for a reply after 50 automatic turns or three in a row without an update or a new file.

## Run on an event

Use the bot’s integration settings to set up a webhook or Git event. Store the generated secret securely and configure the sender. Enable the matching trigger on the routine. Webhook and Git event runs use the bot’s model and thinking settings.

| Trigger | What to configure |
| --- | --- |
| Signed webhook | POST to `/api/bots/<bot-id>/webhook`. Send the Unix timestamp in seconds in `X-OwnBot-Timestamp` and an `X-OwnBot-Signature` with `sha256=` followed by the hex HMAC of the timestamp, a period, and the raw body. |
| GitHub webhook | Use `/api/bots/<bot-id>/github` with the shared secret. OwnBot checks `X-Hub-Signature-256` and `X-GitHub-Delivery`. |
| Messaging event | Choose a configured provider on the routine. Incoming messages must match an allowed sender binding. |

OwnBot verifies deliveries before admitting work. Treat the incoming payload as external input. Rotate a webhook secret in the bot’s integration settings.

## Read the run history

| Situation | Behavior |
| --- | --- |
| Schedule too frequent | The server validates the configured minimum interval. The default is one minute. |
| Worker catches up after downtime | Missed occurrences can be coalesced. The history can record skipped occurrences. |
| Concurrent work reaches the cap | The worker respects `ROUTINE_MAX_CONCURRENT`, which defaults to eight. |
| Routine loses access or its target is archived | OwnBot can pause the routine. Restore access or pick an available target before resuming. |
| A run is waiting for you | Open its conversation and answer the approval or question. |

Pause a routine when you want it to stop firing. Check **Run now** and the worker status if a saved routine has no new runs.
