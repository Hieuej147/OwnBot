# Expense Manager

This remote AG-UI bot records expenses from a conversation, assigns categories, and totals amounts by currency. It uses [OwnBot Agent Kit](../../packages/agent-kit/README.md) and its own LangGraph `StateGraph`.

The agent runs its own expense tools. It can use the OwnBot tools advertised for the turn and implement any additional capabilities in its own service.

| Part | Where it lives |
| --- | --- |
| Agent tools | `record_expenses`, `set_expense_category`, `summarize_expenses`, and `remove_expense` in [server.py](expense_agent/server.py). |
| Ledger | [ledger.py](expense_agent/ledger.py) uses `Decimal`, keeps currencies separate, and holds up to 500 expenses. |
| Host tools | `ask_user` and `ask_ui` clarify categories. `ui_show`, `ui_update`, and `ui_close` render A2UI. The bot also uses the host tool catalog. |
| Prompt | [system.md](prompts/system.md). The kit adds host guidance, turn instructions, and quoted context data after the app prompt. |
| Storage | The agent stores checkpoints and the ledger in RAM by default. The ledger is scoped to the conversation and survives compaction. |

Set `AGENT_TOOL_POLICY_MODE=rules` to pause for approval before deleting an expense.

## Run

From this directory, install the locked dependencies with uv. `PYTHONPATH` loads the kit directly from source without a build or Hatchling.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit
cp .env.example .env
chmod 600 .env
```

Set `AGENT_TOKEN` to at least 32 characters and fill in `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, and `AGENT_LLM_API_KEY` in your copy of the [example settings](.env.example). Quote shell values as needed. The model timeout defaults to 60 seconds and can be changed with `AGENT_LLM_TIMEOUT_SECONDS`. You can set `AGENT_STORAGE_KEY` to a separate secret of at least 32 characters to keep storage keys stable when rotating `AGENT_TOKEN`. Run the following from the example directory.

```sh
(
  set -a
  . ./.env
  set +a
  PYTHONPATH=../../packages/agent-kit/src uv run --frozen --no-sync \
    uvicorn expense_agent.server:app --factory --host 127.0.0.1 --port 8124
)
```

## Connect OwnBot

Create a bot with the remote agent runtime and enter `http://127.0.0.1:8124/`. Allow the loopback origin and set the credential in OwnBot’s `.env`.

```dotenv
REMOTE_AGENT_PRIVATE_ORIGINS=http://127.0.0.1:8124
REMOTE_AGENT_CREDENTIALS={"http://127.0.0.1:8124": {"header": "Authorization", "value": "Bearer <AGENT_TOKEN>"}}
```

For an agent deployed at a public HTTPS URL, enter that URL and its credential if required.

## Persist the ledger

With the default RAM storage, restarting the process clears the expense ledger, the graph's checkpoints, and pending approvals. OwnBot keeps its transcript in its own database.

To keep the ledger and graph state across restarts, create a separate Postgres database for Expense Manager and give its database role permission to create tables. Install the locked Postgres extra from this directory.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit --extra postgres
```

Set `AGENT_DATABASE_URL` to the agent database connection string and `AGENT_STORAGE_KEY` to a stable secret of at least 32 characters in `.env`. Start the sample with the same Uvicorn command. When someone permanently deletes a chat in OwnBot, the kit removes its ledger and all checkpoints, including earlier compaction checkpoints and pending approvals. See the [Agent Kit storage guide](../../packages/agent-kit/README.md#enable-postgres) for pool sizing.

## Customize the graph

The app creates a `StateGraph(ChatState)` and installs the kit's model and tool nodes with `attach_host_tools`. Add LangChain `@tool` functions to `native_tools` and list allowed OwnBot tools in `HOST_TOOLS`. Summaries are read-only. Recording and categorizing are explicitly allowed. Removal uses a custom prompt with the expense and amount, so rules mode asks only once. Ledger tools use the kit's conversation namespace helper with the LangGraph store. See the [module table and integration examples](../../packages/agent-kit/README.md) for `create_agent`, settings, and storage.

## Test

Tests use a fake model and run without API keys. Pytest adds the app and kit source to its import path.

```sh
uv run --frozen --no-sync pytest -q tests
```

## Requirements and related guides

Use Python 3.11–3.14 and uv. [pyproject.toml](pyproject.toml) and the lockfile pin the dependencies. The app exposes `POST /` for AG-UI and `GET /health` for readiness. Authenticated `GET /info` publishes the sample's identity and host tool names. Authenticated `DELETE /threads/{conversationId}` clears stored state and the ledger. Its configuration belongs to the separate example process.

See [Remote agents](../../docs/remote-agents.md) for request bodies, host-tool continuation, and credential scope.
