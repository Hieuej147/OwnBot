# Memory and skills

Use memory for facts a bot should keep across conversations. Use skills for instructions it should follow when carrying out a task.

## Save a fact

Open the bot’s **Memory** settings and choose **Add memory**. Save one fact at a time and choose how the bot uses it.

| Memory type | When the bot uses it |
| --- | --- |
| Essential | Included in the bot’s context for each turn. Keep it for short facts the bot routinely needs. |
| Searchable | Available when the bot looks it up. Use it for details that matter only to some tasks. |

You can set an optional website on a memory. Edit or delete a saved fact in the same panel. Facts you add or edit are protected against bot changes. The panel shows the memory count, configurable limit, and essential space used.

Set **Memory review** to have the bot review the conversation at the selected interval. With a CLI bot, review can also run after a pause or context reset when enabled. Group memory and messaging sender memory have their own scope. See [Groups](groups.md#keep-group-context) and [Messaging](messaging.md).

## Enable semantic recall

The operator can configure an OpenAI-compatible embeddings endpoint, model, and dimension. Match those values on the API and worker. Memory text and recall queries are sent to the configured service. The recall query tool is governed and asks by default when no earlier policy decides it. See [Configuration](configuration.md#enable-semantic-memory-and-skill-imports).

## Add a skill

1. Open **Settings → Skills**. Select a built-in skill, choose **New skill**, or use **Import** for a local skill package. Public GitHub import appears when the operator enables it.
2. For a new skill, write a short description and task instructions. Include supporting files in the skill package when they are needed.
3. Open the bot’s **Skills** settings and pin the revision you want the bot to use.
4. Ask the bot to perform a task that uses the skill. Review the result and its tool activity.

Your skill library keeps revisions. Editing a skill creates a new revision. Review the difference and update a bot’s pin to give it the new instructions. Built-in skill attribution appears in the library.

## Turn a demonstration into instructions

Use [Teach](computers.md#teach-a-task) to capture a workflow on the bot’s computer. Review the draft before sending it into chat. The bot can propose a skill revision using the demonstration. Review its preview and make the approval decision. Host skill learning settings determine whether eligible background revisions are saved automatically or held for review.

The bot’s active instructions and pinned skills can be sent to its configured remote agent. Keep credentials in the appropriate credential settings.
