from collections.abc import Sequence, Set
from functools import partial
from typing import Any, NotRequired

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, SystemMessage
from langchain_core.tools import BaseTool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.types import Send

from .approval import Policy, resolve_policy, run_native
from .inputs import host_call_ids, model_inputs


class ChatState(MessagesState):
    host_pending: NotRequired[list[str]]
    a2ui_action: NotRequired[Any]


ChatState.__annotations__["ag-ui"] = NotRequired[dict[str, Any]]


def attach_host_tools(
    builder: StateGraph, *, model: BaseChatModel, prompt: str,
    native_tools: Sequence[BaseTool] = (), allowed: Set[str] = frozenset(), policy: Policy | None = None,
) -> None:
    native_names = {tool.name for tool in native_tools}
    if len(native_names) != len(native_tools) or native_names & allowed:
        raise ValueError("Native and host tools must have distinct names")
    system_prompt = SystemMessage(content=prompt)

    async def model_node(state: ChatState):
        instruction, schemas = model_inputs(state, system_prompt, native_tools, allowed)
        tools = [*native_tools, *schemas]
        runnable = model.bind_tools(tools) if tools else model
        response = await runnable.ainvoke([instruction, *state["messages"]])
        if not isinstance(response, AIMessage):
            raise ValueError("Chat model did not return an assistant message")
        return {"messages": [response], "host_pending": host_call_ids(response, state, allowed)}

    async def destination(state: ChatState):
        pending = state.get("host_pending") or ()
        # Independent tasks give each approval its own resume ID and checkpoint completed siblings.
        return [
            Send("tools", [{**call, "type": "tool_call"}])
            for call in state["messages"][-1].tool_calls if call["id"] not in pending
        ] or END

    builder.add_node("model", model_node)
    builder.add_edge(START, "model")
    builder.add_conditional_edges("model", destination, ["tools", END])
    # Also answers a call to a tool nobody offered, so it stays even without native tools.
    node = ToolNode(native_tools, awrap_tool_call=partial(run_native, policy=resolve_policy(policy)))

    async def after_native(state: ChatState):
        return END if state.get("host_pending") else "model"

    builder.add_node("tools", node)
    builder.add_conditional_edges("tools", after_native, [END, "model"])


def create_chat_graph(*, model: BaseChatModel, prompt: str, checkpointer,
                      native_tools: Sequence[BaseTool] = (), allowed: Set[str] = frozenset(), policy: Policy | None = None):
    builder = StateGraph(ChatState)
    attach_host_tools(builder, model=model, prompt=prompt, native_tools=native_tools, allowed=allowed, policy=policy)
    return builder.compile(checkpointer=checkpointer)
