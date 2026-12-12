from collections.abc import Sequence, Set
import json
from typing import Any, NotRequired

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, SystemMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import BaseTool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode


class ChatState(MessagesState):
    host_pending: NotRequired[list[str]]
    a2ui_action: NotRequired[Any]


ChatState.__annotations__["ag-ui"] = NotRequired[dict[str, Any]]


def attach_host_tools(
    builder: StateGraph, *, model: BaseChatModel, prompt: str,
    native_tools: Sequence[BaseTool] = (), allowed: Set[str] = frozenset(),
) -> None:
    native_names = {tool.name for tool in native_tools}
    if len(native_names) != len(native_tools) or native_names & allowed:
        raise ValueError("Native and host tools must have distinct names")

    async def model_node(state: ChatState):
        context = state.get("ag-ui", {})
        host_tools = [tool for tool in context.get("tools", ()) if tool["name"] in allowed]
        schemas = [
            {"type": "function", "function": {
                "name": tool["name"], "description": tool["description"],
                "parameters": tool.get("parameters") or {"type": "object", "properties": {}},
            }}
            for tool in host_tools
        ]
        tools = [*native_tools, *schemas]
        runnable = model.bind_tools(tools) if tools else model
        instructions = [SystemMessage(content=prompt)]
        if context.get("context"):
            instructions.append(SystemMessage(content=json.dumps(context["context"], default=str)))
        response = await runnable.ainvoke([*instructions, *state["messages"]])
        if not isinstance(response, AIMessage):
            raise ValueError("Chat model did not return an assistant message")
        host_names = {tool["name"] for tool in host_tools}
        if any(call["name"] not in host_names | native_names for call in response.tool_calls):
            raise ValueError("Model requested a tool that was not advertised")
        return {
            "messages": [response],
            "host_pending": [call["id"] for call in response.tool_calls if call["name"] in host_names],
        }

    async def destination(state: ChatState):
        message = state["messages"][-1]
        if not message.tool_calls:
            return END
        return "tools" if any(call["name"] in native_names for call in message.tool_calls) else END

    builder.add_node("model", model_node)
    builder.add_edge(START, "model")
    builder.add_conditional_edges("model", destination, ["tools", END] if native_tools else [END])
    if native_tools:
        node = ToolNode(native_tools)

        async def invoke_native(state: ChatState, config: RunnableConfig):
            message = state["messages"][-1]
            native = [call for call in message.tool_calls if call["name"] in native_names]
            filtered = message.model_copy(update={"tool_calls": native})
            return await node.ainvoke({**state, "messages": [*state["messages"][:-1], filtered]}, config)

        async def after_native(state: ChatState):
            return END if state.get("host_pending") else "model"

        builder.add_node("tools", invoke_native)
        builder.add_conditional_edges("tools", after_native, [END, "model"])


def create_chat_graph(*, model: BaseChatModel, prompt: str, checkpointer,
                      native_tools: Sequence[BaseTool] = (), allowed: Set[str] = frozenset()):
    builder = StateGraph(ChatState)
    attach_host_tools(builder, model=model, prompt=prompt, native_tools=native_tools, allowed=allowed)
    return builder.compile(checkpointer=checkpointer)
