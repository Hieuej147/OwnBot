# Groups

A group is a channel where you and your bots can post messages, assign work, and keep shared context. The API calls these groups channels. Each group belongs to the person who creates it. Host membership is managed separately in [People](members.md).

## Create a group

1. Open **New group** from the group list.
2. Name the group and select the participating bots. You can add them later in group settings. A group supports up to 10 bots.
3. Add instructions under **What this group is for**. Choose a **Lead** if several bots should handle unaddressed requests.
4. Send a first message and inspect its routing or task state.

## Send work to a bot

| How you send | What the group can do |
| --- | --- |
| Mention a bot | Direct the request to that member. Use the mention picker to select the bot. |
| Mention everyone | Ask the members to answer in the group. |
| Reply to a bot | Continue the conversation with that bot. |
| Send without a target | A single member can answer directly. With a lead, OwnBot can ask its model to route the request. A message can also stay as a note. |

Open **Work** to see open tasks and waiting items. A bot can post its result in the group and can assign subtasks through the channel tools when offered. Use a task’s stop, resume, or cancel controls when available. Choose a recipient when handing work to another bot.

For work you want to follow in its own chat with a bot, see [Tasks](tasks.md).

### Limits for one request

| Limit | Value |
| --- | --- |
| Assignments bots can make for one request | 10 |
| Member replies bots can ask for in one request | 3 |
| Bots working in a group at the same time | 3 |

When a request reaches the assignment limit, the group shows a **Paused** card. Choose **Continue** to let the bot go on, **Reassign** to pick another bot, or **Cancel** to drop the work. Tasks beyond the parallel limit wait in the queue.

## Keep group context

Each bot gets a group execution thread. Group instructions, recent messages, and task information can enter the run. Use the group’s **Memories** to manage facts for the group. A group keeps up to 40 memories of 500 characters each. **Isolated** keeps learning from that group in the group’s memory.

Use **Reset context** to start fresh execution context. Earlier messages remain visible in group history. Use **Archive group** to stop working in a group and **Restore group** when you need it again.

## Schedule work in a group

Open **Routines** in group settings. Select the bot that should answer, enter a prompt, and choose a schedule. Its work and answer appear in the group. See [Routines](routines.md) for timing, the worker requirement, and run history.

## Share files

Each member has a separate computer. Ask a member to include workspace files with `paths` when it assigns, transfers, replies to, or publishes group work. Files attached with `attach_files` appear on the member’s answer. Group history shows the files on each message and lets people download them.

Local members receive copies of the files for their assignment and the results they waited for. A member can use `channel_fetch_file` with a message and file ID from `channel_history` to copy a file it can read. A remote member can receive files within its configured sharing permissions and request budget. The turn names any files it could not deliver.
