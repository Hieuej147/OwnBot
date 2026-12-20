from collections.abc import Sequence, Set
from contextvars import ContextVar

from ag_ui.core.types import RunAgentInput
from langchain_core.messages import AIMessage, SystemMessage
from langchain_core.tools import BaseTool, StructuredTool, ToolException
from langgraph.prebuilt import ToolRuntime
from langgraph.prebuilt.tool_node import ToolCallRequest

from ..context import OwnBotContext

CONVERSATION_KEY = "ownbot_conversation_key"
request_input: ContextVar[RunAgentInput | None] = ContextVar("ownbot_request_input", default=None)


def conversation_namespace(runtime: ToolRuntime, *parts: str) -> tuple[str, ...]:
    """Return a business-data store namespace that survives transcript compaction."""
    key = runtime.config.get("configurable", {}).get(CONVERSATION_KEY)
    if not isinstance(key, str) or not key:
        raise ValueError("The tool must run through an OwnBot LangGraph adapter")
    return (key, *parts)


def offered_host_tools(state: dict, allowed: Set[str]) -> list[dict]:
    """The tools OwnBot advertised for this request that the agent also allows."""
    request = request_input.get()
    advertised = ([tool.model_dump() for tool in request.tools or ()]
                  if request is not None else state.get("ag-ui", {}).get("tools", ()))
    return [tool for tool in advertised if tool["name"] in allowed]


def model_inputs(
    state: dict, prompt: SystemMessage | None, tools: Sequence[BaseTool | dict], allowed: Set[str],
) -> tuple[SystemMessage | None, list[dict]]:
    request = request_input.get()
    state_input = state.get("ag-ui", {})
    context = OwnBotContext.parse(
        (request.context or ()) if request is not None else state_input.get("context", ())
    )
    sections = context.prompt_sections()
    if sections:
        text = "\n\n".join(sections)
        if prompt is None:
            prompt = SystemMessage(content=text)
        else:
            base = prompt.content
            content = f"{base}\n\n{text}" if isinstance(base, str) else [*base, "\n\n" + text]
            prompt = prompt.model_copy(update={"content": content})

    native_names = {
        tool.name if isinstance(tool, BaseTool) else tool.get("function", tool).get("name")
        for tool in tools
    }
    native_names.discard(None)
    if native_names & allowed:
        raise ValueError("Native and host tools must have distinct names")
    schemas = [
        {"type": "function", "function": {
            "name": tool["name"], "description": tool["description"],
            "parameters": tool.get("parameters") or {"type": "object", "properties": {}},
        }}
        for tool in offered_host_tools(state, allowed)
    ]
    return prompt, schemas


async def answer_unknown_tool(request: ToolCallRequest, handler, *, message: str | None = None):
    """Run a call to a tool nobody offered as one that fails, so its error is streamed as a result too."""
    if request.tool is not None:
        return await handler(request)
    name = request.tool_call["name"]

    async def unavailable(**_):
        raise ToolException(message or f"{name} is not a valid tool here. Use only the tools you were given.")

    tool = StructuredTool.from_function(
        coroutine=unavailable, name=name, description="Unavailable", infer_schema=False,
        args_schema={"type": "object", "properties": {}}, handle_tool_error=True,
    )
    return await handler(request.override(tool=tool))


def host_call_ids(response: AIMessage, state: dict, allowed: Set[str]) -> list[str]:
    """Calls OwnBot must answer. Any other call runs in the agent, where an unknown tool gets an error
    result the model can correct instead of ending the run."""
    if any(not call.get("id") for call in response.tool_calls):
        raise ValueError("Model omitted a tool call ID")
    names = {tool["name"] for tool in offered_host_tools(state, allowed)}
    return [call["id"] for call in response.tool_calls if call["name"] in names]
