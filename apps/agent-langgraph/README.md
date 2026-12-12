# LangGraph agent example

This sample declares an OpenAI-compatible model, a [system prompt](prompts/system.md), a word-count tool, and a simulated note deletion tool. The same graph calls native tools and requests host tools over AG-UI. Set `AGENT_TOOL_POLICY_MODE=rules` to require approval for the simulated deletion. OwnBot manages access to host tools.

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

`AGENT_LLM_TIMEOUT_SECONDS` defaults to 60. `AGENT_TOOL_POLICY_MODE=rules` turns on the sample’s simulated deletion approval.

## Connect OwnBot

Enter `http://127.0.0.1:8123` in the bot's remote agent settings. For this loopback origin, set `REMOTE_AGENT_PRIVATE_ORIGINS=http://127.0.0.1:8123` in OwnBot's environment and configure a bearer credential via `REMOTE_AGENT_CREDENTIALS`. For a public HTTPS endpoint, enter its URL and credential if required.

The sample keeps its checkpoints in memory. Pass a durable checkpointer to `build_app` if the agent needs to recover after a restart. OwnBot stores its transcript separately in Postgres.

## Test

Tests use an in-process fake model.

```sh
PYTHONPATH=../../packages/agent-kit/src uv run --frozen --no-sync pytest -q ../../packages/agent-kit/tests tests
```

## Requirements and entry points

Use Python 3.11–3.14 and uv. [pyproject.toml](pyproject.toml) and the lockfile describe the environment. [server.py](ownbot_agent/server.py) builds the graph, reads the provider settings, and serves `POST /` and `GET /health` through Agent Kit.

See [Remote agents](../../docs/remote-agents.md) for the complete wire flow and [Providers](../../docs/providers.md#use-a-model-api) for the model API setup.
