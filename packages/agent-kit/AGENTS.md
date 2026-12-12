# Agent Kit rules

- Keep the core limited to AG-UI models and Pydantic. Put framework or server dependencies in extras.
- Isolate checkpoints by namespace, credential, and thread. Use `context.checkpoint_id` for persistence and keep the received wire IDs on AG-UI events.
- Preserve supported wire profiles and request size limits. Keep OwnBot in charge of validating A2UI and authorizing host tools.
- Use fake models in tests and keep real API keys out of fixtures. Dependency pins live in [pyproject.toml](pyproject.toml).

Follow the [LangGraph example setup](../../apps/agent-langgraph/README.md). From that app directory, run `PYTHONPATH=../../packages/agent-kit/src uv run --frozen --no-sync pytest -q ../../packages/agent-kit/tests tests`.
