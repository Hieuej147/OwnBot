# Model providers

Use a provider CLI inside OwnBot’s Docker sandbox, or connect an external AG-UI agent that calls your model API.

## Install and connect a provider CLI

1. Enable [Docker computers](computers.md#enable-computers). Open **Settings → Providers** as the owner.
2. Open the provider and select **Install**. The supervisor installs a release pinned by OwnBot and verifies its download.
3. Select **Connect account** when the provider offers sign-in. Follow the link, enter the device code, or paste the provider’s response when prompted. Select **Use API key** if your provider supports that option.
4. Wait for the provider to become ready. In the bot editor, choose **Provider CLI**, select the provider, and choose a model if you want to override its default.

OpenCode can use its free models once installed. For other providers, follow the connection options shown for the installed release. Provider login is separate from the identity provider used to sign in to OwnBot.

The usage report on a provider's page counts calls recorded for that CLI. The Providers overview shows usage across all providers and remote agents.

## Look up a pinned CLI

The [supervisor provider lock](../apps/supervisor/src/provider-lock.ts) fixes release versions, supported architectures, hashes, login methods, and provider destinations.

| Provider ID | Pinned release | Connection path in the lock |
| --- | --- | --- |
| `claude` | `2.1.263` | Claude account or API key |
| `codex` | `0.160.1` | Device sign-in or OpenAI API key |
| `opencode` | `2.4.4` | Device sign-in or key, optional for free models |
| `cursor` | `2026.09.28-64d2043` | Sign-in link |
| `cline` | `3.0.68` | Device sign-in |
| `kimi` | `1.52.0` | Device sign-in |
| `devin` | `3000.14.30821` | Browser sign-in with a pasted callback URL |
| `copilot` | `1.0.105` | Device sign-in |
| `mistral` | `3.1.0` | Browser sign-in with a pasted callback URL, or API key |
| `grok` | `1.0.22` | Device sign-in |
| `antigravity` | `1.5.4` | Paste flow or API key |
| `pi` | `1.1.0` | Named API key |
| `inception`, `deepseek`, `openrouter` | Pi `1.1.0` | API key |
| `hermes` | `0.23.2` | Device sign-in |
| `muse` | `1.4.4-R5419.1` | Device sign-in or API key |

## Keep provider state isolated

The supervisor starts login processes in dedicated Docker operations and exposes only the connection prompt the UI needs. CLI login material lives in the provider home volume. Installed binaries live in versioned runtime volumes. OwnBot does not put provider CLI login tokens in its Postgres chat store.

Members can connect a personal account from **Settings → Providers** on web or mobile when the host has the provider installed. Select **Connect account** and follow the provider's device or browser sign-in instructions. Pi accepts a named API key as `NAME=value`. Inception, DeepSeek, and OpenRouter each ask for their own API key. Custom ACP has no managed sign-in.

Private bots use the signed-in person's account. A connection attempt expires after ten minutes and can be resumed from the same browser session or mobile device. Private bots using a personal sign-in or an owner provider grant have the same governed computer tools as owner bots. A computer that mounts a personal provider home requires shell isolation. Disconnect after the provider finishes any active run.

The host owner can set **Native tools for members** for each provider. It applies to members who use their own sign-in or an owner provider grant; the owner's own runs keep the provider's tools. Claude defaults to native tools enabled and keeps them under per-call rules, because its hook checks each native call with OwnBot. Other providers require an explicit opt-in, and a run that requires per-call enforcement uses OwnBot tools only. A provider without a verified way to disable native tools cannot start in that mode. Calls that a provider runs on its own lack per-call approval and may be absent from the OwnBot audit.

When members create or edit a bot, the provider picker lists the providers their workspace can use. If a bot's saved provider loses access, the picker keeps it visible and labels it **unavailable**.

The local provider home store uses Docker volumes on the supervisor's node. Set `PROVIDER_HOME_STORE=local` to select this backend. Provider homes have opaque names and ownership labels, and the supervisor checks them before mounting. Runtime volumes are shared across accounts. The sign-in container mounts the account home and the pinned runtime. On fresh deployments the host account uses the same opaque naming scheme.

The model list in bot settings comes from the provider CLI. The supervisor keeps host account lists across restarts for up to 30 days and fetches it again on the next request after the CLI version or account changes. As the owner, select **Refresh models** on the provider's web settings page or in the mobile bot editor to fetch the list now. Providers that do not need a screen list their models without starting the account computer's desktop. Personal model lists and reported usage windows are scoped to the account generation and cleared on disconnect. Claude Code and Codex report account usage windows.

Provider sessions run in the sandbox. The supervisor gives them a scoped workspace, provider configuration, and the destinations required for their provider. OwnBot configures the pinned CLIs to disable telemetry and automatic updates where they expose supported controls. The host manages runtime updates.

The bot computer routes supported provider shell calls through a filesystem jail and starts those commands with the workspace as `HOME`. Coverage depends on how the provider starts the command. Shell lookup through `PATH` can use the jail's wrappers, while a provider that launches an absolute shell path directly needs its own integration. Built-in file readers and editors run with the provider process's permissions.

## Share provider access with invited members

1. Enable [Team computers](computers.md#choose-who-uses-the-computer).
2. As the host owner, install a supported provider and save a key under **Settings → Providers → Use API key**.
3. In **People**, acknowledge the provider terms and turn on that provider under **Providers for members’ private bots**. To grant access to an existing bot, open the member’s **Access and sessions** settings and grant access to the bot there.

Shared runs use the saved key from the host, keep provider state in a separate home, and expose OwnBot’s governed tool bridge. Shared runs require the key even when the provider supports account sign-in or free models.

| Shared provider | Key to save | Native tool controls |
| --- | --- | --- |
| Claude Code | Anthropic API key | Empty built-in tool list and strict MCP configuration |
| Codex | OpenAI API key | Native shell, image, web and agent tools disabled. The read-only sandbox refuses `apply_patch` without approval. |
| OpenCode | OpenCode Go API key | Only OpenCode Go models are available. The shared agent denies tools by default and allows only the OwnBot MCP namespaces. |
| Pi | A model provider API key as `NAME=value`, for example `OPENAI_API_KEY=<key>` | MCP-only tool allowlist. Copilot subscription tokens are for private use. |
| Inception, DeepSeek, OpenRouter | API key from the named provider | Same MCP-only allowlist as Pi |

## Change versions

As the owner, open the installed provider in **Settings → Providers** and use the available version or update controls. OwnBot installs approved pins. Upstream update checks can report that a newer release exists before OwnBot includes it in the lock. A running bot is bound to its current runtime. Start a new turn after switching and verify that the provider is ready.

## Use a model API

Run a remote AG-UI endpoint that calls your model service. The [LangGraph example](../apps/agent-langgraph/README.md) reads `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, and `AGENT_LLM_API_KEY` for an OpenAI-compatible API. Set those values on the agent process. Add its URL to OwnBot as an **External AG-UI agent**.

Keep the agent’s model key separate from the credential OwnBot uses to reach the agent. Follow [Remote agents](remote-agents.md) to support attachments, rich UI, and the host tool loop.
