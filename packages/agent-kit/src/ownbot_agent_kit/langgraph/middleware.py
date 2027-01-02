from collections.abc import Set
from typing import Any, NotRequired

from langchain.agents.middleware import AgentMiddleware, AgentState, hook_config
from langchain_core.messages import AIMessage
from langgraph.types import Command

from .approval import Policy, resolve_policy, run_native
from .inputs import host_call_ids, model_inputs


class _State(AgentState):
    host_pending: NotRequired[list[str]]


_State.__annotations__["ag-ui"] = NotRequired[dict[str, Any]]


class OwnBotMiddleware(AgentMiddleware):
    """Supply OwnBot prompt sections and delegate advertised tools to the host."""

    state_schema = _State

    def __init__(self, *, allowed_host_tools: Set[str] = frozenset(), policy: Policy | None = None):
        self.allowed_host_tools = frozenset(allowed_host_tools)
        self.policy = resolve_policy(policy)

    async def abefore_agent(self, state, runtime):
        return {"host_pending": []}

    @hook_config(can_jump_to=["end"])
    async def abefore_model(self, state, runtime):
        if state.get("host_pending"):
            return {"jump_to": "end"}
        return None

    async def awrap_model_call(self, request, handler):
        prompt, schemas = model_inputs(
            request.state, request.system_message, request.tools, self.allowed_host_tools,
        )
        return await handler(request.override(system_message=prompt, tools=[*request.tools, *schemas]))

    @hook_config(can_jump_to=["end"])
    async def aafter_model(self, state, runtime):
        response = next(message for message in reversed(state["messages"]) if isinstance(message, AIMessage))
        pending = host_call_ids(response, state, self.allowed_host_tools)
        if pending and len(pending) == len(response.tool_calls):
            return {"host_pending": pending, "jump_to": "end"}
        return {"host_pending": pending}

    async def awrap_tool_call(self, request, handler):
        if request.tool_call["id"] in request.state.get("host_pending", ()):
            # In a mixed round only the native siblings run here. OwnBot supplies the host results.
            return Command()
        return await run_native(request, handler, policy=self.policy)
