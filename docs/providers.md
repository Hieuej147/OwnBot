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
| `copilot` | `1.0.105` | Device sign-in or OpenAI BYOK through the model gateway for members |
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

The host owner can set **Native tools for members** for each provider. It applies to members who use their own sign-in or an owner provider grant; the owner's own runs keep the provider's tools. Claude defaults to native tools enabled and keeps them under per-call rules, because its hook checks each native call with OwnBot. Other providers require an explicit opt-in. Once enabled, every member run on that provider keeps its native tools, even when approvals, auto review or Boundaries apply: those calls run in the member's computer sandbox under its egress rules, skip per-call approval and Boundaries, and may be absent from the OwnBot audit. OwnBot's other tools stay available. A provider without a verified way to disable native tools cannot start with them off.

OpenCode uses Exa for native web search and sends search permission requests to OwnBot. Its provider computer can reach `mcp.exa.ai` with Web access off. Exa's public search endpoint needs no separate key. Search queries go to Exa.

ACP agents that send supported question forms during a turn can receive answers in chat.

When members create or edit a bot, the provider picker lists the providers their workspace can use. If a bot's saved provider loses access, the picker keeps it visible and labels it **unavailable**.

The local provider home store uses Docker volumes on the supervisor's node. Set `PROVIDER_HOME_STORE=local` to select this backend. Provider homes have opaque names and ownership labels, and the supervisor checks them before mounting. Runtime volumes are shared across accounts. The sign-in container mounts the account home and the pinned runtime. On fresh deployments the host account uses the same opaque naming scheme.

The model list in bot settings comes from the provider CLI. The supervisor keeps host account lists across restarts for up to 30 days and fetches it again on the next request after the CLI version or account changes. As the owner, select **Refresh models** on the provider's web settings page or in the mobile bot editor to fetch the list now. Providers that do not need a screen list their models without starting the account computer's desktop. Personal model lists and reported usage windows are scoped to the account generation and cleared on disconnect. Claude Code and Codex report account usage windows.

Provider sessions run in the sandbox. The supervisor gives them a scoped workspace, provider configuration, and the destinations required for their provider. OwnBot configures the pinned CLIs to disable telemetry and automatic updates where they expose supported controls. The host manages runtime updates.

The bot computer routes supported provider shell calls through a filesystem jail and starts those commands with the workspace as `HOME`. Coverage depends on how the provider starts the command. Shell lookup through `PATH` can use the jail's wrappers, while a provider that launches an absolute shell path directly needs its own integration. Built-in file readers and editors run with the provider process's permissions.

## Share provider access with invited members

1. Enable the [model gateway](../apps/model-gateway/README.md).
2. As the host owner, install a supported provider and save a key under **Settings → Providers → Use API key**.
3. In **People → Team keys for members**, acknowledge the provider terms and enable the provider. To share an existing bot, grant the member access in **Access and sessions**.
4. Use **Access and sessions** to set a daily or concurrent quota for that member and provider. Quotas are off by default. Daily quota resets at midnight UTC.

Members see **Team key (shared)** under **Settings → Providers** on web and mobile, with usage and reset time when a quota applies. A personal account takes precedence for a private bot. A specific owner-account grant takes precedence over a Team key.

The computer sends CLI inference through its loopback relay with placeholder authentication. The gateway reads the Team key on the host and attaches it to requests to the provider. The same setup works for Private and Team computer storage. A disabled gateway, missing key or revoked Team provider makes shared inference unavailable.

Team-key runs follow the provider’s **Native tools for members** setting, just like personal accounts. Boundaries, Approvals and Audit still apply to OwnBot tools and to Claude's native calls. OpenCode requires native tools to be enabled for member runs.

| Shared provider | Key to save |
| --- | --- |
| Claude Code | Anthropic API key |
| Codex | OpenAI API key |
| OpenCode | OpenCode Go API key |
| Pi | A named key as `NAME=value`. Supported Team keys are Anthropic, OpenAI, DeepSeek, OpenRouter, Mistral, Groq, Cerebras, xAI, Together and Fireworks. |
| Inception, DeepSeek, OpenRouter | API key from the named provider |
| GitHub Copilot | OpenAI API key as `OPENAI_API_KEY=value`. The gateway uses OpenAI Responses and offers GPT-5.4 mini. |
| Gemini (Antigravity) | Gemini Developer API key from Google AI Studio. |

With a Team key, OpenCode Go models that use the OpenAI or Anthropic API work. Go models served through the Gemini API are not available through the gateway.

### Grant access to an owner account

Enable the model gateway and connect Claude Code, Codex, Kimi, or Mistral Vibe in **Settings → Providers**. To use a saved API key, choose **Use API key** there. Kimi accepts a Kimi Code key for this gateway route. Vibe 3.1.0 uses the key saved by its browser sign-in on headless Linux.

Copilot and Antigravity support **My API key** grants and Team keys. Save the same key format listed above. Copilot uses the named entry to identify an OpenAI key for BYOK. The owner's direct Copilot session uses GitHub sign-in. Antigravity uses the Gemini Developer API for member grants. [Copilot BYOK authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) · [Antigravity Gemini API setup](https://antigravity.google/docs/gemini-api/)

On web or mobile, open **People**, select the member, and choose **Use my provider account** for the relevant provider. Select the credential, review and acknowledge the provider terms, then grant access. Optional daily and concurrent limits default to unlimited. Members see **Owner's subscription** or **Owner's API key** and their run usage under **Settings → Providers**. Revoking the grant stops active runs using it. Kimi, Vibe, Copilot, and Antigravity require **Native tools for members** to be enabled.

The Kimi grant offers Kimi for Coding and the Vibe grant offers Mistral Medium 3.5. Provider quotas and billing still apply to the owner's account. Kimi's hosted search and fetch endpoints are outside the inference allowlist.

## Change versions

As the owner, open the installed provider in **Settings → Providers** and use the available version or update controls. OwnBot installs approved pins. Upstream update checks can report that a newer release exists before OwnBot includes it in the lock. A running bot is bound to its current runtime. Start a new turn after switching and verify that the provider is ready.

## Use a model API

Run a remote AG-UI endpoint that calls your model service. The [LangGraph example](../apps/agent-langgraph/README.md) reads `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, and `AGENT_LLM_API_KEY` for an OpenAI-compatible API. Set those values on the agent process. Add its URL to OwnBot as an **External AG-UI agent**.

Keep the agent’s model key separate from the credential OwnBot uses to reach the agent. Follow [Remote agents](remote-agents.md) to support attachments, rich UI, and the host tool loop.
