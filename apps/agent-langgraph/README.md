# LangGraph agent example

This sample declares an OpenAI-compatible model, a [system prompt](prompts/system.md), a word-count tool, and a simulated note deletion tool. It uses LangChain's `create_agent` with `OwnBotMiddleware` to call native tools and request host tools over AG-UI. Set `AGENT_TOOL_POLICY_MODE=rules` to require approval for the simulated deletion. OwnBot manages access to host tools.

## Run

From this directory, install the locked wheels. Load Agent Kit from the workspace source for this example.

```bash
uv sync --frozen --no-install-package ownbot-agent-kit
cp .env.example .env
chmod 600 .env
```

Set `AGENT_TOKEN` to at least 32 characters in `.env`. Fill in `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, and `AGENT_LLM_API_KEY`. Quote shell values as needed. Run the following from the example directory.

```bash
(
  set -a
  . ./.env
  set +a
  PYTHONPATH=../../packages/agent-kit/src uv run --frozen --no-sync \
    uvicorn ownbot_agent.server:app --factory --host 127.0.0.1 --port 8123
)
```

`AGENT_LLM_TIMEOUT_SECONDS` defaults to 60. You can set `AGENT_STORAGE_KEY` to a separate secret of at least 32 characters to keep storage keys stable when rotating `AGENT_TOKEN`. `AGENT_TOOL_POLICY_MODE=rules` turns on the sample’s simulated deletion approval.

## Connect OwnBot

Enter `http://127.0.0.1:8123` in the bot's remote agent settings. For this loopback origin, set `REMOTE_AGENT_PRIVATE_ORIGINS=http://127.0.0.1:8123` in OwnBot's environment and configure a bearer credential via `REMOTE_AGENT_CREDENTIALS`. For a public HTTPS endpoint, enter its URL and credential if required.

## Persist agent state

By default the sample stores checkpoints, pending approvals, and tool data in RAM. Restarting clears that state. OwnBot keeps its transcript in its own database.

To keep the agent's state across restarts, create a separate Postgres database for the agent and give its database role permission to create tables. Install the locked Postgres extra from this directory.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit --extra postgres
```

Set `AGENT_DATABASE_URL` to the agent database connection string and `AGENT_STORAGE_KEY` to a stable secret of at least 32 characters in `.env`. Start the sample with the same Uvicorn command. When someone permanently deletes a chat in OwnBot, the kit removes its checkpoints, including earlier compaction checkpoints and pending approvals, along with any stored tool data. See the [Agent Kit storage guide](../../packages/agent-kit/README.md#enable-postgres) for pool sizing.

## Add a tool

Wrap a Python function with LangChain's `@tool` and add it to the `tools` list in `create_agent`. Place `@native_tool("read_only")` above `@tool` for reads like word counting. The middleware asks for effects like `delete_note` and unmarked tools in rules mode. Add OwnBot tool names to `HOST_TOOLS` to allow the model to use them when OwnBot advertises them. The sample publishes its name, description, version, and host tool names in authenticated `GET /info`. See the [module table and integration examples](../../packages/agent-kit/README.md) for custom graphs and settings.

## Test

Tests use an in-process fake model.

```sh
uv run --frozen --no-sync pytest -c pyproject.toml -q ../../packages/agent-kit/tests tests
```

To include the Postgres tests, install the Postgres extra and set `AGENT_KIT_TEST_DATABASE_URL` to a separate test database whose name ends in `_test`. The test role needs permission to create schemas.

## Requirements and entry points

Use Python 3.11–3.14 and uv. [pyproject.toml](pyproject.toml) and the lockfile describe the environment. [server.py](ownbot_agent/server.py) builds the graph, reads the provider settings, and serves the AG-UI stream, readiness, identity, and conversation deletion through Agent Kit.

The agent can use the OwnBot tools advertised for the turn. Implement commands, file access, browsing, and long-running work as tools in the agent service.

See [Remote agents](../../docs/remote-agents.md) for the complete wire flow and [Providers](../../docs/providers.md#use-a-model-api) for the model API setup.
