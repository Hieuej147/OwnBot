# OwnBot Agent Kit

Use this Python kit to serve remote agents over AG-UI. The core depends on AG-UI models and Pydantic. Your app owns its model, prompt, internal tools, and checkpoints. OwnBot stores the transcript and authorizes host tools.

## Serve an agent

Implement `run(context: RunContext)` as an async generator that yields AG-UI events. `context.request` holds the wire IDs. Use `context.checkpoint_id` to isolate agent state across deployments, credentials, and threads.

```python
from ownbot_agent_kit import AgentSettings, create_app

app = create_app(agent, settings=AgentSettings.from_environment())
```

The `serve` extra provides an SSE endpoint and `GET /health`.

| Setting | Requirement or default |
| --- | --- |
| `AGENT_TOKEN` | At least 32 characters. |
| `AGENT_NAMESPACE` | Defaults to `ownbot`. |
| `AGENT_WIRE_PROFILE` | Defaults to `ownbot-0.0.59`. Choose `1.0` to emit newer wire fields. |
| `AGENT_MAX_REQUEST_BYTES` | Defaults to 16 MiB. |

The `a2ui` extra builds tool arguments or activity snapshots for `urn:ownbot:a2ui:chat`. OwnBot validates them before storage and display. See [pyproject.toml](pyproject.toml) for pins and package license metadata.

## Examples and tests

See the [LangGraph example](../../apps/agent-langgraph/README.md) for setup and the [Expense Manager](../../apps/agent-expenses/README.md) for A2UI and approvals. The [Agent Kit rules](AGENTS.md) give the focused test command.

## Choose an integration

| Module | Use |
| --- | --- |
| [core](src/ownbot_agent_kit/core) | Agent settings, the run context, and AG-UI wire validation. |
| [http.py](src/ownbot_agent_kit/http.py) | FastAPI route factory with bearer auth, body limits, and SSE. |
| [langgraph](src/ownbot_agent_kit/langgraph) | Adapts a graph to AG-UI and handles transitions between native and host tools. |
| [a2ui](src/ownbot_agent_kit/a2ui) | Builds host-compatible rich UI surfaces and parses actions. |

Use Python 3.11–3.14. The `serve`, `langgraph`, `a2ui`, and `test` extras in [pyproject.toml](pyproject.toml) declare the optional portions of the library. Validate request and event behavior using the test command in the [LangGraph example](../../apps/agent-langgraph/README.md#test).

## Render a surface

Use the A2UI helper to produce `ui_show` tool arguments or an activity snapshot. Use `urn:ownbot:a2ui:chat` as the catalog for OwnBot surfaces. When users act on a rendered surface, read the action in `forwardedProps.a2uiAction.userAction`. See [Remote agents](../../docs/remote-agents.md#read-the-request) for request and continuation fields.
