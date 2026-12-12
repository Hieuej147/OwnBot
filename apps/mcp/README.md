# OwnBot sample MCP server

This local, opt-in sample uses the official Python MCP SDK and listens only on `127.0.0.1`.
It serves Streamable HTTP at `/mcp` and legacy SSE at `/sse` with messages at `/messages/`.
Notes are stored in memory until the process exits. The SDK’s OpenTelemetry middleware is disabled.

## Run

Install uv and Python 3.11–3.14. Dependencies are locked and uv is configured to use wheels only.

```bash
cd apps/mcp
uv sync --frozen
uv run --frozen python server.py
```

## Configure the sample

| Variable | Default | Purpose |
| --- | --- | --- |
| `OWNBOT_SAMPLE_MCP_PORT` | `8130` | Loopback port |
| `OWNBOT_SAMPLE_MCP_TOKEN` | unset | Require `Authorization: Bearer <token>` on both transports |
| `OWNBOT_SAMPLE_MCP_EXTRA_TOOLS` | `0` | Set to `1` to register 30 dummy tools and exercise the lazy catalog |

Start the sample with a fixture token and extra tools if you want to exercise catalog discovery.

```bash
env OWNBOT_SAMPLE_MCP_TOKEN=sample-token-123 OWNBOT_SAMPLE_MCP_EXTRA_TOOLS=1 uv run --frozen python server.py
```

Read-only tools include `echo`, `add`, `list_notes`, and `repeat_label`. `save_note` writes a note and
`delete_note` deletes one. `repeat_label` validates its nested input strictly.

## Connect OwnBot

Set both origin lists in OwnBot’s development `.env` and restart the API and worker. Match the port used by the sample.

```bash
MCP_ORIGINS=http://127.0.0.1:8130
MCP_PRIVATE_ORIGINS=http://127.0.0.1:8130
```

In the bot panel, open **Connectors → MCP servers → Add server**. Choose the transport that matches the endpoint.

| Transport | Endpoint |
| --- | --- |
| Streamable HTTP | `http://127.0.0.1:8130/mcp` |
| SSE | `http://127.0.0.1:8130/sse` |

Use a slug such as `local`, test the connection, and grant the server's tools to the bot. When the
sample token is set, add a secret in **Secrets** whose value is the full string `Bearer <token>`;
select that secret on the MCP server and set its header to `Authorization`.

## Test

```bash
cd apps/mcp
uv run --frozen python -m unittest test_server.py
```

To run the optional OwnBot connector test, start the sample server in one terminal. From the repository
root in another terminal, use the same port and token as the server.

```bash
env OWNBOT_SAMPLE_MCP=1 pnpm exec vitest run packages/testkit/src/mcp-sample.test.ts
```

If authentication is enabled, include `OWNBOT_SAMPLE_MCP_TOKEN` in that command's environment. The
test is skipped by default and connects only to `127.0.0.1`.

## Entry point and related guides

[server.py](server.py) registers the sample tools and mounts both HTTP transports. The [project manifest](pyproject.toml) pins the Python environment. See [Integrations](../../docs/integrations.md#add-an-mcp-server) for credential and tool-grant setup.
