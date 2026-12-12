# Expense Manager

This remote AG-UI bot records expenses from a conversation, assigns categories, and totals amounts by currency. It uses [OwnBot Agent Kit](../../packages/agent-kit/README.md) and a plain LangGraph `StateGraph` without the Deep Agents framework.

| Part | Where it lives |
| --- | --- |
| Agent tools | `record_expenses`, `set_expense_category`, `summarize_expenses`, and `remove_expense` in [server.py](expense_agent/server.py). |
| Ledger | [ledger.py](expense_agent/ledger.py) uses `Decimal`, keeps currencies separate, and holds up to 500 expenses. |
| Host tools | `ask_user` and `ask_ui` clarify categories. `ui_show`, `ui_update`, and `ui_close` render A2UI. The bot also uses the host tool catalog. |
| Prompt | [system.md](prompts/system.md). OwnBot also passes teaching instructions, memory, and skills in `context`. |
| Storage | `InMemorySaver` and `InMemoryStore` keep the checkpoint and ledger per thread. Restarting the process clears both. |

Set `AGENT_TOOL_POLICY_MODE=rules` to pause for approval before deleting an expense.

## Run

From this directory, install the locked dependencies with uv. `PYTHONPATH` loads the kit directly from source without a build or Hatchling.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit
cp .env.example .env
chmod 600 .env
```

Set `AGENT_TOKEN` to at least 32 characters and fill in `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, and `AGENT_LLM_API_KEY` in your copy of the [example settings](.env.example). Quote shell values as needed. The model timeout defaults to 60 seconds and can be changed with `AGENT_LLM_TIMEOUT_SECONDS`. Run the following from the example directory.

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

## Test

Tests use a fake model and run without API keys. Pytest adds the app and kit source to its import path.

```sh
uv run --frozen --no-sync pytest -q tests
```

## Requirements and related guides

Use Python 3.11–3.14 and uv. [pyproject.toml](pyproject.toml) and the lockfile pin the dependencies. The app exposes `POST /` for AG-UI and `GET /health` for readiness. Its configuration belongs to the separate example process.

See [Remote agents](../../docs/remote-agents.md) for request bodies, host-tool continuation, and credential scope.
