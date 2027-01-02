# OwnBot Agent Kit

Use this Python kit to serve remote agents over AG-UI. Your app supplies its model, system prompt, native tools, and storage. OwnBot stores the transcript, sends it on each turn, and authorizes host tools.

| Module | Responsibility |
| --- | --- |
| [core](src/ownbot_agent_kit/core) | Settings, run identity, scoped storage keys, and AG-UI request and event handling. |
| [context](src/ownbot_agent_kit/context) | Typed OwnBot context entries and prompt rendering. |
| [lifecycle](src/ownbot_agent_kit/lifecycle) | Tool-result matching, conversation locks, and stream keepalives. |
| [langgraph](src/ownbot_agent_kit/langgraph) | AG-UI adapter, LangChain middleware, custom graph integration, and native approvals. |
| [models](src/ownbot_agent_kit/models) | OpenAI-compatible model and environment-based provider setup. |
| [storage](src/ownbot_agent_kit/storage) | Conversation storage and deletion with in-memory and Postgres backends. |
| [server](src/ownbot_agent_kit/server) | FastAPI transport, authentication, and SSE. |
| [a2ui](src/ownbot_agent_kit/a2ui) | Host-compatible UI tool arguments, surfaces, and actions. |

## Serve an agent

Install the `serve` and `langgraph` extras for the integrations below. To serve another framework, implement `run(context: RunContext)` as an async generator that yields AG-UI events with the IDs from `context.request`. Use the scoped `context.checkpoint_id` to persist per-checkpoint state.

```python
from langchain.agents import create_agent

from ownbot_agent_kit import CHAT_HOST_TOOLS, AgentSettings
from ownbot_agent_kit.langgraph import LangGraphAdapter
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware
from ownbot_agent_kit.models import model_from_environment
from ownbot_agent_kit.storage import storage_from_environment

settings = AgentSettings.from_environment()
storage = storage_from_environment(settings)
host_tools = CHAT_HOST_TOOLS
graph = create_agent(
    model=model_from_environment(),
    system_prompt="Help the person organize their notes.",
    tools=[],  # Add your app's LangChain tools here.
    middleware=[OwnBotMiddleware(allowed_host_tools=host_tools)],
    checkpointer=storage.checkpointer,
    store=storage.store,
)
agent = LangGraphAdapter(
    name="notes", graph=graph, allowed_host_tools=host_tools, storage=storage,
)
app = agent.asgi_app(
    settings=settings,
    identity={"name": "Notes", "description": "Helps organize notes", "version": "0.1.0"},
)
```

Host tools are model-visible when OwnBot advertises them and they appear in the agent's allowlist. Import these sets from `ownbot_agent_kit` or `ownbot_agent_kit.host_tools`.

| Set | Tools |
| --- | --- |
| `QUESTION_HOST_TOOLS` | Current time, questions, and approval cards |
| `MEMORY_HOST_TOOLS` | Remember, forget, search, and recall |
| `SKILL_HOST_TOOLS` | List and read skills and their files |
| `BOT_HOST_TOOLS` | List and message bots |
| `GROUP_HOST_TOOLS` | Find and message groups, read history, coordinate group work, and keep group memory |
| `ROUTINE_HOST_TOOLS` | Manage schedules and report a routine outcome |
| `VISUAL_HOST_TOOLS` | Show, update, and close rich UI surfaces and HTML pages |
| `CATALOG_HOST_TOOLS` | Search, describe, and call catalog tools |
| `RESULT_HOST_TOOLS` | Read the rest of a result OwnBot shortened |
| `HISTORY_HOST_TOOLS` | Search and read the bot's own chat history |
| `CHAT_HOST_TOOLS` | The nine chat groups above, excluding routines |

Combine groups with `|`, for example `QUESTION_HOST_TOOLS | SKILL_HOST_TOOLS`. Add routines with `CHAT_HOST_TOOLS | ROUTINE_HOST_TOOLS`. `LangGraphAdapter.asgi_app()` advertises the adapter's allowed tools in the authenticated `GET /info` response. Other adapters can pass `host_tools` to `create_app`. The server limits this response to 16 KiB.

Commands, file access, browsing, and long-running work are tools your agent runs in its own service. Write them as LangChain `@tool` functions, pass them in `tools`, and classify them with `native_tool` from `ownbot_agent_kit.langgraph.approval`.

Place `@native_tool("read_only")` or `@native_tool("effect")` above `@tool`. Unmarked tools count as effects. Both `OwnBotMiddleware` and `attach_host_tools` accept `policy="ask"` or `policy="allow"`. The default asks under `AGENT_TOOL_POLICY_MODE=rules` and allows otherwise. Automatic prompts show the tool name and declared argument names, omitting values. OwnBot handles host tools.

Both graph paths put the agent's system prompt first and give it precedence. The model then receives host guidance, turn instructions, and separately quoted bot name, memories, skills, additional context entries, and summary data in that order. The model can use additional entries such as an A2UI catalog as reference data for tool arguments. A quiet SSE connection sends a keepalive comment every 15 seconds. The endpoint also serves `GET /health`.

When a LangGraph run ends on a model request error, `RUN_ERROR` keeps the message `Agent run failed` and supplies a fixed reason code. The codes are `model_rate_limited` for HTTP 429, `model_access` for 401, 402, or 403, `model_rejected` for other 4xx responses, and `model_unavailable` for 5xx responses, timeouts, or connection failures. Other execution failures use `agent_failed`. The run log records the exception class, HTTP status when available, and reason code.

## Supply your own graph

A run stops after 500 graph steps, and each subagent has the same limit. Pass `max_steps` to `LangGraphAdapter` to change it. A tool round takes several steps.

Use the same model, settings, storage, and adapter. Create a `StateGraph(ChatState)` and add the kit's model and tool loop with `attach_host_tools`.

```python
from langgraph.graph import StateGraph
from ownbot_agent_kit.langgraph import attach_host_tools
from ownbot_agent_kit.langgraph.graph import ChatState

builder = StateGraph(ChatState)
attach_host_tools(
    builder, model=model_from_environment(), prompt="Help the person organize their notes.",
    native_tools=[], allowed=host_tools,
)
graph = builder.compile(checkpointer=storage.checkpointer, store=storage.store)
```

For a custom prompt, set `@native_tool("effect", approval="custom")` and call `request_approval(runtime, message)` from `ownbot_agent_kit.langgraph.approval` before performing it. This skips the automatic prompt. Take the action only if the helper returns true. Reserve `approval="allow"` for explicitly permitted effects such as recording a conversation-local expense. If the person starts a new turn while an approval waits, the adapter closes the suspended tasks. If the process restarted and cannot find an approval, the caller can send a new message.

## Store conversation data

`storage_from_environment(settings)` uses in-memory storage by default. A restart clears LangGraph checkpoints, including pending approvals, and any data saved by tools. OwnBot keeps its transcript in its own database. To supply another backend, implement `ConversationStorage` and compile the graph with its checkpointer and store. The server opens and closes the backend with the app and holds its conversation lease during runs and deletion. The backend tracks each checkpoint ID under its conversation.

A tool can call `conversation_namespace(runtime, "notes")` from `ownbot_agent_kit.langgraph.inputs` to get a namespace for its `runtime.store` data. This namespace survives transcript compaction. Authenticated `DELETE /threads/{conversationId}` removes the conversation's checkpoints and store data and returns 204, including on repeat deletion. It returns 409 while the conversation is running. Control calls use temporary scoped state that the server cleans up at the end of the stream.

### Enable Postgres

1. Create a database for the agent, separate from OwnBot's database. Give the agent's database role permission to create and update tables in its schema.
2. Install `ownbot-agent-kit[langgraph,serve,postgres]` in the agent's environment.
3. Set `AGENT_DATABASE_URL` to the agent database connection string and `AGENT_STORAGE_KEY` to a stable secret of at least 32 characters. Keep the storage key and namespace fixed when rotating `AGENT_TOKEN`.

Build the Postgres storage and compile the graph from a factory running on the serving event loop, as in the samples. The server initializes the database at startup. Postgres preserves checkpoints, pending approvals, and data saved by tools across restarts. Permanent chat deletion clears all of that conversation's stored state, including old compaction checkpoints. After an interrupted process, each startup checks up to 100 temporary control runs for cleanup and skips conversations still locked by another process.

The default pool opens with one connection and grows to 16 per process. Each run or deletion holds one session for its advisory lock and for its own database operations. One slot stays available for work outside a run. At the default size, 15 runs or deletions can proceed concurrently per process. Additional requests receive a 503 until a slot is free. Set `AGENT_DATABASE_POOL_SIZE` to change the limit, and keep the total below the database's connection limit. Code that constructs `PostgresStorage` directly can set `min_size` and `max_size`. If the lock session dies, that run's later database operations fail and its local lease remains held until the stream closes.

## Settings

| Setting | Requirement or default |
| --- | --- |
| `AGENT_TOKEN` | Bearer token of at least 32 characters. |
| `AGENT_DATABASE_URL` | Optional connection string for the agent's separate Postgres database. Without it, storage is in memory. |
| `AGENT_DATABASE_POOL_SIZE` | Most Postgres connections per process. Defaults to 16, at least 2. |
| `AGENT_STORAGE_KEY` | Secret of at least 32 characters. Required with Postgres. Keeping it fixed preserves stored keys when rotating the bearer token. In-memory storage can derive keys from the bearer token. |
| `AGENT_NAMESPACE` | Storage scope. Defaults to `ownbot`. |
| `AGENT_WIRE_PROFILE` | Defaults to `ownbot-0.0.59`. Choose `1.0` to emit newer wire fields. |
| `AGENT_MAX_REQUEST_BYTES` | Defaults to 16 MiB. |
| `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, `AGENT_LLM_API_KEY` | Set these when using `model_from_environment`. The app supplies `langchain-openai`. |
| `AGENT_LLM_TIMEOUT_SECONDS` | Model request timeout. Defaults to 60. |
| `AGENT_LLM_MAX_RETRIES` | Extra attempts when the endpoint is rate limited or unavailable, from 0 to 10. Defaults to 0. An attempt that has started to stream is not repeated. |

Use Python 3.11–3.14. See the [LangGraph example](../../apps/agent-langgraph/README.md) and the [Expense Manager](../../apps/agent-expenses/README.md) for setup and test commands. See [pyproject.toml](pyproject.toml) for the optional extras and their pins.

## Render a surface

The `a2ui` extra builds `ui_show` tool arguments and activity snapshots for `urn:ownbot:a2ui:chat`. OwnBot validates surfaces before storage and display. Read user actions in `forwardedProps.a2uiAction.userAction`. See [Remote agents](../../docs/remote-agents.md#read-the-request) for request and continuation fields.
