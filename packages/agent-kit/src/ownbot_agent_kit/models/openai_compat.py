"""A LangChain chat model for OpenAI-compatible endpoints, including Gemini's.

Gemini 3+ rejects (400) a request whose current turn holds a function call without its thought
signature. langchain-openai drops the signature Gemini returns (``extra_content.google``), and OwnBot
rebuilds the transcript each run, so the real one cannot travel with the history. Google documents a
dummy value for history built elsewhere (docs/thought-signatures, FAQ); it is added only for Gemini's
endpoint. Gemini also refuses, at random, requests whose tool schemas carry many limits
(without_schema_limits). Tool calls a provider streams in one chunk are split the way OpenAI streams them
(split_tool_call_chunks). Needs the application's ``langchain-openai``.
"""
from collections.abc import AsyncIterator
from typing import Any
from urllib.parse import urlsplit

from langchain_core.messages import AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk
from langchain_openai import ChatOpenAI

GEMINI_HOST = "generativelanguage.googleapis.com"
SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"


def is_gemini_endpoint(base_url: str | None) -> bool:
    return bool(base_url) and urlsplit(base_url).hostname == GEMINI_HOST


def with_thought_signatures(payload: dict) -> dict:
    """Marks every assistant tool call that carries no Google extra content; returns the payload."""
    for message in payload.get("messages") or []:
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        for call in message.get("tool_calls") or []:
            google = call.setdefault("extra_content", {}).setdefault("google", {})
            google.setdefault("thought_signature", SKIP_THOUGHT_SIGNATURE)
    return payload


_SCHEMA_LIMITS = frozenset({
    "$schema", "minItems", "maxItems", "minLength", "maxLength", "pattern", "format",
    "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
})


def _without_limits(schema: Any) -> Any:
    if isinstance(schema, list):
        return [_without_limits(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    result = {}
    for key, value in schema.items():
        if key in _SCHEMA_LIMITS or (key == "additionalProperties" and not value):
            continue
        if key in ("properties", "definitions", "$defs") and isinstance(value, dict):
            # These keys are names the tool chose, not schema keywords.
            result[key] = {name: _without_limits(item) for name, item in value.items()}
        elif key in ("const", "default", "enum", "examples", "required"):
            result[key] = value
        else:
            result[key] = _without_limits(value)
    return result


def without_schema_limits(payload: dict) -> dict:
    """Drops the limits from the tool schemas a model sees; returns the payload.

    With a tool call in the history and many limits across the schemas, such as the ones in ui_show,
    Gemini answers "Request contains an invalid argument" to some of the identical requests (8 of 12
    measured with gemini-3.5-flash-lite, none without the limits). Whoever runs the tool still checks
    the arguments.
    """
    if payload.get("tools"):
        payload["tools"] = [
            {**tool, "function": {**tool["function"], "parameters": _without_limits(tool["function"]["parameters"])}}
            if "parameters" in tool.get("function", {}) else tool
            for tool in payload["tools"]
        ]
    return payload


class _CallIndexes:
    """Gives index-less tool-call chunks a stable index: a named chunk starts the next call."""

    def __init__(self) -> None:
        self.next = 0
        self.last: int | None = None

    def of(self, chunk: dict) -> int | None:
        if chunk.get("index") is not None:
            return chunk["index"]
        if chunk.get("name"):
            self.last, self.next = self.next, self.next + 1
        return self.last


def split_tool_call_chunks(chunk: ChatGenerationChunk, indexes: _CallIndexes) -> list[ChatGenerationChunk]:
    """One chunk per stream step, as OpenAI streams calls: the name first, then the arguments.

    Some providers (Gemini) send a call's name and whole arguments in one index-less chunk.
    ag_ui_langgraph emits only TOOL_CALL_START for a chunk that names a call and drops its
    arguments (agent.py, is_tool_call_start_event), so the host would get a call without them.
    """
    message = chunk.message
    calls = getattr(message, "tool_call_chunks", None) or []
    if not calls:
        return [chunk]
    calls = [{**call, "index": indexes.of(call)} for call in calls]
    if not any(call.get("name") and call.get("args") for call in calls):
        return [chunk] if calls == list(message.tool_call_chunks) else [_with_calls(chunk, calls)]
    heads = [{**call, "args": ""} if call.get("name") else call for call in calls]
    tails = [{"name": None, "args": call["args"], "id": None, "index": call["index"]}
             for call in calls if call.get("name") and call.get("args")]
    rest = [ChatGenerationChunk(message=AIMessageChunk(content="", id=message.id, tool_call_chunks=[tail])) for tail in tails]
    return [_with_calls(chunk, heads), *rest]


def _with_calls(chunk: ChatGenerationChunk, calls: list[dict]) -> ChatGenerationChunk:
    message = chunk.message
    return ChatGenerationChunk(
        message=AIMessageChunk(
            content=message.content, id=message.id, additional_kwargs=message.additional_kwargs,
            response_metadata=message.response_metadata, usage_metadata=message.usage_metadata,
            tool_call_chunks=calls,
        ),
        generation_info=chunk.generation_info,
    )


class OpenAICompatibleChat(ChatOpenAI):
    """ChatOpenAI for any OpenAI-compatible endpoint: Gemini's thought signatures, and tool calls
    streamed in the shape ag_ui_langgraph reads (split_tool_call_chunks)."""

    def _get_request_payload(self, input_: Any, *, stop: list[str] | None = None, **kwargs: Any) -> dict:
        payload = super()._get_request_payload(input_, stop=stop, **kwargs)
        return without_schema_limits(with_thought_signatures(payload)) if is_gemini_endpoint(self.openai_api_base) else payload

    async def _astream(self, messages: Any, stop: list[str] | None = None, run_manager: Any = None,
                       **kwargs: Any) -> AsyncIterator[ChatGenerationChunk]:
        # The parent reports each chunk to run_manager before yielding it; report the split ones instead.
        indexes = _CallIndexes()
        async for chunk in super()._astream(messages, stop=stop, run_manager=None, **kwargs):
            for part in split_tool_call_chunks(chunk, indexes):
                if run_manager:
                    await run_manager.on_llm_new_token(part.text, chunk=part)
                yield part
