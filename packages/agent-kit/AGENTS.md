# Agent Kit rules

- Keep `core` limited to AG-UI models and Pydantic. Keep `context` and `lifecycle` independent of web and graph frameworks. See the [module table](README.md) for where to add code.
- Put LangChain agent hooks in `langgraph/middleware.py` and custom `StateGraph` wiring in `langgraph/graph.py`. Share prompt rendering and tool rules across both. Use `create_agent` for new agents that need a standard model and tool loop.
- Keep checkpoint IDs scoped by namespace, credential or storage key, and thread. Use the conversation namespace helper for tool data that should survive compaction. Track each checkpoint in its storage backend so deletion covers all versions of the conversation.
- Keep the received wire IDs on AG-UI events. Preserve wire profiles, request size limits, and authenticated identity and deletion routes. Keep OwnBot in charge of A2UI validation and host tool authorization.
- Use fake models and scoped fixture credentials. Dependency pins live in [pyproject.toml](pyproject.toml).

Follow the [LangGraph example setup](../../apps/agent-langgraph/README.md). From that app directory, run `uv run --frozen --no-sync pytest -c pyproject.toml -q ../../packages/agent-kit/tests tests`.
