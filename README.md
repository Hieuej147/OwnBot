# OwnBot

Self-host AI bots with persistent chat, governed tools, and optional Docker computers.

[CI](.github/workflows/ci.yml) · [Security checks](.github/workflows/security.yml) · [MIT license](LICENSE) · **Alpha**

![OwnBot with four bots in the sidebar and a bot answering with a list and a table](docs/images/hero.png)

## What OwnBot runs

OwnBot is a web app and a host for your bots. Give each bot instructions, select a runtime, and start a conversation. The host stores its conversations, memory, and run activity in Postgres. One owner runs the deployment and can invite other people to use it.

| Run a bot with | How it works |
| --- | --- |
| Provider CLI | Install a pinned provider through the supervisor. The CLI runs inside an isolated Docker computer. |
| External AG-UI agent | Connect an endpoint that accepts a turn over HTTP and streams AG-UI events back. |
| Model API | Run an agent that calls your model endpoint, then connect the agent over AG-UI. The repository includes OpenAI-compatible examples. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img src="assets/architecture-light.svg" alt="OwnBot architecture. People use the web or mobile app to reach the OwnBot API on your own host. The server accepts a turn, a worker runs it and streams live events back, and Postgres keeps chats, run events, memory and audit. Bots run as a provider CLI such as Claude Code or Codex in the bot's Docker computer, or as an AG-UI agent: a bundled example or your own endpoint. Every tool call OwnBot runs passes through govern(): policy, a question to a person when needed, an audit record, then the call runs once. Only then does it reach the bot's computer, connectors such as MCP servers and Composio apps, or built-in tools for memory, skills, tasks, routines and groups.">
</picture>

The API checks who can use the bot or thread and admits the turn. A worker runs it and records the stream. The browser can reconnect and continue reading. Every tool call OwnBot executes goes through `govern()` for policy and audit before it reaches the tool. An external agent can ask the host to perform an authorized action and continue after the result.

Read the [architecture guide](docs/overview.md) for the request flow and data boundaries.

## Talk to a bot and share files

Open a bot to start a direct conversation. See its reply as it streams, inspect tool activity, and answer questions or approvals in the thread. Stop a run from the conversation when needed.

A dot and bold title identify unread chats, and each bot shows how many of its chats are unread. Open a chat to read the latest reply, or use **Mark as unread** in the chat menu to come back to it later. Read status follows your account across devices.

A bot with a computer can attach files to its replies. To send a file in a direct chat, choose **Attach files** in the composer. On the web you can also drop or paste files into the chat. On mobile you can choose photos, take a photo, or browse files. You can send files on their own or with a message. File records are stored in Postgres and their bytes live in shared artifact storage.

| When you want to | Use |
| --- | --- |
| Keep working on the same topic | Return to the conversation in the bot’s thread list. |
| Intervene during a turn | Use the run controls or answer a waiting item. |
| Clear the current context | Use the thread’s context controls. Earlier messages can remain in history. |
| Find old work | Use search or open the thread list. |

A chat message or reply can carry up to 10 attachments. The deployment can lower the artifact limit from 25 MiB per file. Files upload before you send. A follow-up with files waits in the queue until the current turn ends. Use **Clear context** when you want to keep the thread but start a fresh working context. The app also offers **Compact context** where the runtime supports it.

![A bot reply with a downloadable Markdown file attached](docs/images/chat.png)

## Give bots memory and skills

Save facts in a bot’s **Memory** settings. Mark facts essential to add them to its working context or searchable so the bot can look them up. Configure a memory review interval when you want the bot to review conversations. An operator can opt into semantic recall with a configured embeddings endpoint.

Open **Skills** to create instructions, use the built-in catalog, or import a skill package. Pin a revision to a bot. Update the pin after you review a revision.

| Use | Store |
| --- | --- |
| A stable fact about the work | Bot memory |
| Instructions and supporting files for a task | Skill revision |
| Notes specific to an isolated group | Group memory |

See [Memory and skills](docs/memory-and-skills.md).

## Give a bot a computer

Enable the Docker supervisor to give a bot a workspace with a browser, shell, and desktop. Provider CLIs also run in the sandbox. A separate egress proxy enforces restricted browsing when Web access is off. Web access uses a routed network with a required host firewall.

| Task | Where to do it |
| --- | --- |
| Watch the bot use the desktop | **Computer → Screen** |
| Perform a step yourself | Take control in the screen viewer. |
| Move a computer file | Use **Files** or ask the bot to attach it in chat. |
| Demonstrate a task | Record it in **Teach**, review the draft, and send it to the bot. |

Takeovers let you intervene when the bot requests help. The computer stays in its isolated runtime while you work through the live view. Release control so the bot can continue.

Use **Website logins** for saved sign-in details that belong to a particular site. The browser uses them on the saved site. Keep your provider login in **Providers** and service credentials in **Secrets**.

![The live screen of a bot computer showing a web page in its browser](docs/images/computer.png)

See [Computers](docs/computers.md) for the host setup, control sessions, and file transfer.

Use [OwnBot Desktop for Linux](docs/desktop.md) for tray notifications and optional bot access to your own computer.

## Work in groups

Create a group, add bots, and write instructions for that group. Mention a bot to give it a task or make a request to the group. A lead can route unaddressed work. Bots can use group tools to post results and coordinate subtasks.

Use the group’s **Work** panel to see pending tasks and actions waiting for you. An isolated group keeps its learning in group memory. Group conversations and the people you invite to the host have separate access rules.

![A group conversation where three bots answer the person who mentioned them](docs/images/groups.png)

See [Groups](docs/groups.md) and [Members](docs/members.md).

## Run work in a task

Use **New task** in **Tasks** or ask a bot in chat to take on work you want to come back to. See [Tasks](docs/tasks.md) for saving work for later, checking progress, and reviewing results.

Open **Files** to find and preview bot outputs and chat attachments. See [Files](docs/files.md).

## Put work on a schedule

Create a routine from a bot’s **Routines** settings. Enter a task and choose a preset or cron expression. Pick a timezone, test it with **Run now**, and review its history. You can also schedule work in a group or use signed webhook, GitHub, or messaging triggers where configured.

| Example | Setup |
| --- | --- |
| Send a weekday summary | Add a weekday schedule and choose the conversation. |
| Ask for one reminder | Ask the bot in chat for a one-time run. |
| React to a verified event | Configure the event source on the bot and enable its routine trigger. |

The worker dispatches routines. Their turns follow the same approval and tool policy as other runs. See [Routines](docs/routines.md).

## Approve actions and set boundaries

Review a call when OwnBot asks before acting. Approve it once, deny it, or save an **Always allow** rule when the action is eligible. An administrator can set host-wide boundaries, require review, and cap computer commands.

| Control | Where it applies |
| --- | --- |
| Personal and bot-scoped rules | Actions the bot takes for you |
| Team rules and boundaries | Calls across the deployment |
| Audit | Decision history and action failures |
| Effect ledger | Deduplication and replay checks for tracked effects |

![A bot waiting for approval to run a command, with Allow once, Always allow, and Deny](docs/images/approvals.png)

The default `always_allow` mode allows calls that reach the final policy fallback. Earlier rules and built-in approval checks still apply. See [Approvals and boundaries](docs/approvals-and-boundaries.md) for the `rules` mode and the full decision order.

## Connect apps and tools

Register an MCP server and grant its tools to a bot. Or enable Composio on the host, connect an account, and select which tools the bot can use. Bots find tools through the catalog and call them through policy.

| Integration | What you set up |
| --- | --- |
| MCP | Server origin, transport, optional credential, and tool grant |
| Composio | Operator project key, allowed toolkits, account connection, and tool grant |
| External AG-UI | Agent endpoint and optional agent credential |

See [Integrations](docs/integrations.md) or run the [sample MCP server](apps/mcp/README.md) locally.

## Show rich UI in a conversation

Bots can show A2UI surfaces such as cards and forms. When a surface offers an action, the app sends it back to the conversation. Bots can also render HTML pages in a sandboxed viewer. The viewer and host validate what the bot can display or interact with. A bot can reference eligible media from its own files.

| Output | Use it for |
| --- | --- |
| Text and attachments | Explanations, reports, and downloadable files |
| A2UI surface | Comparisons, charts with data tables, flow diagrams, timelines, galleries of attached images, and forms |
| HTML page | Simulations, animations, and other custom interactive pages in the conversation’s viewer |

Bots choose a visual when it helps explain the answer or makes it easier to compare options or take action. Ask for a specific format in your message. Set a bot's **Rich UI** to **Off** to use chat text and Markdown.

![A bot reply with a comparison table and a bar chart](docs/images/rich-ui.png)

See [Remote agents](docs/remote-agents.md#stream-a-response) and the [Expense Manager example](apps/agent-expenses/README.md) for an end-to-end rich UI example.

## Invite members and share bots

The owner signs in first with a configured identity provider. Invite a member by verified email, or invite an administrator to help manage the host. Grant access to specific bots and use team settings to decide what they can do.

| Role | Use |
| --- | --- |
| Owner | Bootstrap the host and manage access and member provider settings. |
| Admin | Manage non-owner accounts and deployment governance. |
| Member | Work with personal and explicitly shared resources. |

See [Members](docs/members.md) for invitations and revocation.

## Receive Slack and Teams messages

An operator can enable Slack or Microsoft Teams. Configure the credentials for a bot and allow a specific sender in a specific conversation. OwnBot verifies inbound messages before starting work. Enable replies and routine notifications per sender binding when needed.

See [Messaging](docs/messaging.md).

## Requirements

| To run | You need |
| --- | --- |
| Development checkout | Git, Node.js 24, pnpm `10.33.4`, and Docker with Compose. |
| A responding bot | A reachable AG-UI agent or a supported provider CLI with Docker computers. |
| Python examples | Python and uv. Each example lists its setup. |
| Production | A trusted Linux Docker host, a hostname and HTTPS, an identity provider, and the release manifest. |

CI pins Node through [.nvmrc](.nvmrc). The matching pnpm version is in [package.json](package.json).

You can run the development host before choosing a bot runtime.

## Quick start from source

Run on a trusted development machine. Use a fresh checkout. If you already have a development `.env` or database, keep it and follow [Development](docs/development.md#start-the-stack).

```bash
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
docker compose up -d --wait postgres
docker compose exec -T postgres createdb -U postgres ownbot_dev
pnpm --filter @ownbot/db db:migrate
pnpm --parallel --filter @ownbot/server --filter @ownbot/worker --filter @ownbot/web run dev
```

1. Open the URL Vite prints, usually [http://localhost:5173](http://localhost:5173).
2. The development template starts a local single-user host with computers off.
3. To get a reply, start the [LangGraph sample](apps/agent-langgraph/README.md), configure its origin and credential, and create an **External AG-UI agent** bot. The [remote agent guide](docs/remote-agents.md#connect-an-agent) covers this setup.
4. For a provider CLI, [enable local computers](apps/supervisor/README.md#local-development), then [install and connect the provider](docs/providers.md#install-and-connect-a-provider-cli).

Stop the foreground processes with `Ctrl+C`. Run `docker compose stop postgres` to stop the database and retain its volume.

### Check the first run

| Check | Expected result |
| --- | --- |
| `curl -fsS http://localhost:3000/health` | The API can reach its database. |
| Open the Vite URL | The local single-user app is ready to create a bot. |
| Send a message with a connected runtime | The worker records the turn and the reply appears in the conversation. |
| Open a conversation again | The thread and its saved messages are still available. |

If a message is accepted but does not advance, check the worker. If the bot cannot connect to its runtime, check the endpoint or provider status. See [Troubleshooting](docs/troubleshooting.md).

## Self-host in production

Use the [self-hosting guide](docs/self-hosting.md) and [Compose runbook](infra/compose/README.md). They show how to deploy the pinned image set, register sign-in callbacks, start the stack, and restore a backup.

Use the [configuration reference](docs/configuration.md) when changing policy defaults, resource limits, external endpoints, or storage. Use the copy of the environment template that matches your deployment method.

| Deployment file | When to use it |
| --- | --- |
| [Development template](.env.example) | API, worker, Vite proxy, and optional local supervisor in a source checkout |
| [Production template](infra/compose/.env.example) | Pinned Compose deployment with HTTPS and provider sign-in |
| [Computer overlay](infra/compose/docker-compose.computers.yml) | Production supervisor, CLI provider runtimes, and bot computers |

Before inviting people, sign in as the bootstrap owner and verify a bot run. Preserve your environment secrets with your backups.

## Documentation

| Guide | Use it to |
| --- | --- |
| [Documentation index](docs/README.md) | Find every guide and app or package reference. |
| [Self-hosting](docs/self-hosting.md) | Install, secure, upgrade, and recover a host. |
| [Configuration](docs/configuration.md) | Look up environment variables, defaults, and limits. |
| [Architecture](docs/overview.md) | Follow requests, runs, events, and tool actions. |
| [Providers](docs/providers.md) | Install a CLI, sign in, or connect a model API through an agent. |
| [Voice](docs/voice.md) | Set up dictation, read-aloud, and hands-free calls. |
| [Remote agents](docs/remote-agents.md) | Implement or connect an AG-UI endpoint. |
| [Computers](docs/computers.md) | Set up the supervisor, watch a screen, or teach a task. |
| [Approvals and boundaries](docs/approvals-and-boundaries.md) | Choose rules and inspect decisions. |
| [Integrations](docs/integrations.md) | Connect MCP servers and Composio tools. |
| [Routines](docs/routines.md) | Schedule or trigger work. |
| [Groups](docs/groups.md) | Coordinate bots in a shared channel. |
| [Memory and skills](docs/memory-and-skills.md) | Save facts and reuse instructions. |
| [Members](docs/members.md) | Invite users and manage access. |
| [Messaging](docs/messaging.md) | Connect Slack or Microsoft Teams. |
| [Development](docs/development.md) | Set up the workspace, run tests, and build images. |
| [Releasing](docs/releasing.md) | Follow the image publish workflow. |
| [Troubleshooting](docs/troubleshooting.md) | Diagnose startup, provider, and egress failures. |
| [Client contracts](packages/contracts/README.md) | Use authenticated HTTP and SSE from a client. |

## Development

Start with [Development](docs/development.md) for database setup and worktrees. Run your changes through the relevant tests and [CI gates](.github/workflows/ci.yml). The repository includes isolated Postgres tests and Playwright flows with fake providers.

## Contributing

Read [Contributing](CONTRIBUTING.md) before sending a patch. Keep the PR focused, target `main`, and report the checks you ran. Follow [AGENTS.md](AGENTS.md) when using a coding assistant.

## Security

Report vulnerabilities privately through the channel in [SECURITY.md](SECURITY.md). Use placeholders and redacted diagnostics in public issues.

## License

OwnBot’s own code uses the [MIT License](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) for component attributions and license terms.
