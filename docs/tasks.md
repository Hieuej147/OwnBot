# Tasks

A task gives a provider CLI bot a goal and a chat of its own. Use one for work with many dependent steps, a result you want to review later, or a run you want to leave in the background. Your bot can answer a question or use tools for short jobs in the current chat.

If a bot switches to an external AG-UI agent, existing tasks keep their chats and review actions.

## Start a task

1. Open **Tasks** and select **New task** (the plus button).
2. Describe the goal and what you want delivered. Choose the bot and select **Send**.
3. To keep the brief without starting work, choose **Save for later** under **Send options**. Open it in **Up next** and select **Start** when you're ready.

You can also ask a bot in a private chat to start a task or save one for later. The bot passes a brief to the task since the task cannot see the original chat. Select the title on the task card to open it. A saved task card also has **Start**.

## Find your tasks

| View | What it shows |
| --- | --- |
| **Active** | Open tasks grouped by status. |
| **Up next** | Tasks saved for later, including ones a bot suggests. |
| **Resolved** | Tasks you marked done. Expand this section in **Active**. |
| **Archived** | Tasks you set aside. Open it from **Task list options**. |

Use **Search by title** or sort by **Recent activity** or **Newest**.

| Status | What it means |
| --- | --- |
| **Up next** | The brief is saved and work hasn't started. |
| **Working** | Work is running or queued, or the bot is waiting to continue or hear back from another bot. |
| **Needs input** | Open the task and respond to the request. Answer questions and review approvals in the task chat. [Approval rules](approvals-and-boundaries.md) apply there too. |
| **Ready for review** | The bot finished its work and you can review the result. |
| **Failed** | The run ended with an error. Read the reason in the task chat and select **Try again** to retry the failed turn. |
| **Stopped** | The latest run was cancelled. You can send a message in its chat to pick up the work. |
| **Resolved** | You marked the task done. |

## Review the work

Use the task chat to read the result or send follow-up instructions. Open **Task details** for **Summary**, **Plan**, **Updates**, and **Files**. Summary shows the brief until the bot provides a summary. The plan shows steps the bot has shared. Updates include progress notes and review decisions. Files show attachments from the task.

- Select **Mark as done** (**Done** on mobile) when you've reviewed the result. To put a resolved task back in **Active**, choose **Reopen** in **Task options** or reply in its chat.
- Choose **Stop** to stop an active run or cancel a scheduled continuation.
- Choose **Archive** in **Task options** to stop its work and set it aside. You can read its chat in **Archived** and choose **Unarchive** to make it editable again.

When a task from a private chat needs input or reaches an outcome, that chat gets a report card with a short preview and **Open task**. Once the chat is free, the bot can post one short update covering finished tasks. If you send a message first, the bot gets the pending results with your turn. Task review alerts use **Needs attention** in the phone's notification settings.

## Continue over several days

If the work needs to wait or won't fit in one run, the bot can schedule another turn in the same task for 15 minutes to 7 days later. The task shows **Waiting until** with the local wake time and the bot's next step. Use **Continue now** to bring the wake time forward, **Stop** to cancel it, or reply to start a turn while it waits.

The task asks for a reply if it needs to continue after 50 automatic turns or after three automatic turns in a row without a progress note or a new file. Your reply resets those counts. The [run limits](configuration.md#set-run-and-routine-limits) apply to each turn.

Scheduled wake times and queued starts survive a host restart. Overdue work can run when the worker returns. If a run times out or [recovery](overview.md#recover-abandoned-work) records it as interrupted, an open task can schedule a follow-up turn to check the work already done, subject to the same continuation limits.

## Limits on creating tasks

Bots and [routines](routines.md#create-tasks-from-a-check-in) can keep up to 20 open or saved tasks per person across their bots. Mark a task done or archive it to free a slot. Tasks you create yourself are outside this cap. A task can ask another bot for help through bot messaging. To create a separate task or set up a repeating routine, start from a chat. A task that needs to wait can use `task_continue`.
