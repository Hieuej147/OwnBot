from collections.abc import Set
from typing import Any, NotRequired

from langchain.agents.middleware import AgentMiddleware, AgentState, hook_config
from langchain_core.messages import AIMessage
from langgraph.types import Command

from .inputs import host_call_ids, model_inputs


class _State(AgentState):
    host_pending: NotRequired[list[str]]


_State.__annotations__["ag-ui"] = NotRequired[dict[str, Any]]


class OwnBotMiddleware(AgentMiddleware):
    """Supply OwnBot prompt sections and delegate advertised tools to the host."""

    state_schema = _State

    def __init__(self, *, allowed_host_tools: Set[str] = frozenset()):
        self.allowed_host_tools = frozenset(allowed_host_tools)

    async def abefore_agent(self, state, runtime):
        return {"host_pending": []}

    @hook_config(can_jump_to=["end"])
    async def abefore_model(self, state, runtime):
        if state.get("host_pending"):
            return {"jump_to": "end"}
        return None

    async def awrap_model_call(self, request, handler):
        prompt, schemas, native_names = model_inputs(
            request.state, request.system_message, request.tools, self.allowed_host_tools,
        )
        response = await handler(request.override(system_message=prompt, tools=[*request.tools, *schemas]))
        for message in response.result:
            if isinstance(message, AIMessage):
                host_call_ids(message, schemas, native_names)
        return response

    @hook_config(can_jump_to=["end"])
    async def aafter_model(self, state, runtime):
        response = next(message for message in reversed(state["messages"]) if isinstance(message, AIMessage))
        pending = [call["id"] for call in response.tool_calls if call["name"] in self.allowed_host_tools]
        if pending and len(pending) == len(response.tool_calls):
            return {"host_pending": pending, "jump_to": "end"}
        return {"host_pending": pending}

    async def awrap_tool_call(self, request, handler):
        if request.tool_call["id"] in request.state.get("host_pending", ()):
            # In a mixed round only the native siblings run here. OwnBot supplies the host results.
            return Command()
        return await handler(request)
