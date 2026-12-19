from collections.abc import Sequence, Set
from contextvars import ContextVar

from ag_ui.core.types import RunAgentInput
from langchain_core.messages import AIMessage, SystemMessage
from langchain_core.tools import BaseTool
from langgraph.prebuilt import ToolRuntime

from ..context import OwnBotContext

CONVERSATION_KEY = "ownbot_conversation_key"
request_input: ContextVar[RunAgentInput | None] = ContextVar("ownbot_request_input", default=None)


def conversation_namespace(runtime: ToolRuntime, *parts: str) -> tuple[str, ...]:
    """Return a business-data store namespace that survives transcript compaction."""
    key = runtime.config.get("configurable", {}).get(CONVERSATION_KEY)
    if not isinstance(key, str) or not key:
        raise ValueError("The tool must run through an OwnBot LangGraph adapter")
    return (key, *parts)


def model_inputs(
    state: dict, prompt: SystemMessage | None, tools: Sequence[BaseTool | dict], allowed: Set[str],
) -> tuple[SystemMessage | None, list[dict], set[str]]:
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
    advertised = ([tool.model_dump() for tool in request.tools or ()]
                  if request is not None else state_input.get("tools", ()))
    schemas = [
        {"type": "function", "function": {
            "name": tool["name"], "description": tool["description"],
            "parameters": tool.get("parameters") or {"type": "object", "properties": {}},
        }}
        for tool in advertised if tool["name"] in allowed
    ]
    return prompt, schemas, native_names


def host_call_ids(response: AIMessage, schemas: Sequence[dict], native_names: Set[str]) -> list[str]:
    host_names = {tool["function"]["name"] for tool in schemas}
    if any(not call.get("id") or call["name"] not in host_names | native_names for call in response.tool_calls):
        raise ValueError("Model requested a tool that was not advertised or omitted its ID")
    return [call["id"] for call in response.tool_calls if call["name"] in host_names]
