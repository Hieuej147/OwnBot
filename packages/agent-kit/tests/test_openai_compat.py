import copy

import pytest

pytest.importorskip("langchain_openai")

import httpx  # noqa: E402
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage  # noqa: E402
from langchain_core.outputs import ChatGenerationChunk  # noqa: E402
from langchain_openai import ChatOpenAI  # noqa: E402
from openai import BadRequestError  # noqa: E402
from pydantic import SecretStr  # noqa: E402

from ownbot_agent_kit.langgraph.openai_compat import (  # noqa: E402
    SKIP_THOUGHT_SIGNATURE,
    OpenAICompatibleChat,
    _CallIndexes,
    is_gemini_endpoint,
    split_tool_call_chunks,
)

HISTORY = [
    HumanMessage("Summarize my expenses"),
    AIMessage("", tool_calls=[
        {"id": "first", "name": "summarize_expenses", "args": {}},
        {"id": "second", "name": "record_expenses", "args": {"items": []}},
    ]),
    ToolMessage("{}", tool_call_id="first"),
    ToolMessage("{}", tool_call_id="second"),
]


def payload(base_url: str, **kwargs) -> dict:
    model = OpenAICompatibleChat(model="any", base_url=base_url, api_key=SecretStr("not-a-real-key"))
    return model._get_request_payload(HISTORY, **kwargs)


def tool_calls(body: dict) -> list[dict]:
    return [call for message in body["messages"] if message["role"] == "assistant" for call in message["tool_calls"]]


def test_gemini_requests_carry_a_thought_signature_on_every_replayed_tool_call():
    calls = tool_calls(payload("https://generativelanguage.googleapis.com/v1beta/openai/"))
    assert [call["extra_content"] for call in calls] == [{"google": {"thought_signature": SKIP_THOUGHT_SIGNATURE}}] * 2


def test_other_endpoints_get_the_payload_unchanged():
    for base_url in ("https://api.openai.com/v1", "https://openrouter.ai/api/v1", "https://generativelanguage.googleapis.com.evil.example/"):
        assert all("extra_content" not in call for call in tool_calls(payload(base_url)))


LIMITED_TOOL = {"type": "function", "function": {"name": "save", "description": "Save", "parameters": {
    "$schema": "http://json-schema.org/draft-07/schema#", "type": "object", "required": ["pattern"], "additionalProperties": False,
    "properties": {
        "pattern": {"type": "string", "minLength": 1, "maxLength": 9, "pattern": "^a", "description": "A name"},
        "minimum": {"type": "array", "minItems": 1, "maxItems": 3, "items": {"anyOf": [{"type": "integer", "minimum": 1}, {"enum": ["minItems"]}]}},
        "labels": {"type": "object", "additionalProperties": {"type": "string", "maxLength": 5}},
    },
}}}


def test_gemini_gets_tool_schemas_without_limits():
    before = copy.deepcopy(LIMITED_TOOL)
    sent = payload("https://generativelanguage.googleapis.com/v1beta/openai/", tools=[LIMITED_TOOL])["tools"][0]["function"]
    assert sent == {"name": "save", "description": "Save", "parameters": {
        "type": "object", "required": ["pattern"],
        "properties": {
            "pattern": {"type": "string", "description": "A name"},
            "minimum": {"type": "array", "items": {"anyOf": [{"type": "integer"}, {"enum": ["minItems"]}]}},
            "labels": {"type": "object", "additionalProperties": {"type": "string"}},
        },
    }}
    assert LIMITED_TOOL == before
    assert payload("https://api.openai.com/v1", tools=[LIMITED_TOOL])["tools"] == [before]


def test_only_googles_host_counts_as_gemini():
    assert is_gemini_endpoint("https://generativelanguage.googleapis.com/v1beta/openai/")
    assert not is_gemini_endpoint(None)
    assert not is_gemini_endpoint("https://example.com/generativelanguage.googleapis.com/")


def chunk(*calls: dict) -> ChatGenerationChunk:
    return ChatGenerationChunk(message=AIMessageChunk(content="", id="m", tool_call_chunks=list(calls)))


def test_openai_shaped_chunks_pass_through_unchanged():
    indexes = _CallIndexes()
    head = chunk({"name": "ask_user", "id": "a", "args": "", "index": 0})
    tail = chunk({"name": None, "id": None, "args": '{"q": 1}', "index": 0})
    assert split_tool_call_chunks(head, indexes) == [head]
    assert split_tool_call_chunks(tail, indexes) == [tail]


def test_whole_calls_in_one_chunk_become_a_name_then_its_arguments_with_distinct_indexes():
    indexes = _CallIndexes()
    first = split_tool_call_chunks(chunk({"name": "ask_user", "id": "a", "args": '{"q": 1}', "index": None}), indexes)
    second = split_tool_call_chunks(chunk({"name": "ui_show", "id": "b", "args": '{"s": 2}', "index": None}), indexes)
    parts = [part.message.tool_call_chunks[0] for part in first + second]
    assert [(p["name"], p["args"], p["index"]) for p in parts] == [
        ("ask_user", "", 0), (None, '{"q": 1}', 0), ("ui_show", "", 1), (None, '{"s": 2}', 1),
    ]
    merged = first[0]
    for part in first[1:] + second:
        merged += part
    assert [(call["name"], call["args"]) for call in merged.message.tool_calls] == [("ask_user", {"q": 1}), ("ui_show", {"s": 2})]


GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai/"
TOOLS = [{"type": "function", "function": {"name": name, "description": name, "parameters": {"type": "object"}}} for name in ("a", "b")]
LARGE = {"type": "function", "function": {"name": "large", "description": "large", "parameters": {
    "type": "object", "properties": {f"field_{index}": {"type": "string"} for index in range(200)}}}}


def refusal(text: str = "Request contains an invalid argument.") -> BadRequestError:
    body = [{"error": {"code": 400, "message": text, "status": "INVALID_ARGUMENT"}}]
    return BadRequestError(f"Error code: 400 - {body}", response=httpx.Response(400, request=httpx.Request("POST", GEMINI)), body=body)


async def replies(monkeypatch, outcomes: list, base_url: str = GEMINI) -> tuple[list[str], list[list[str]]]:
    """Streams once; each outcome is the chunks of one attempt, ended by an error if it holds one."""
    attempts = []

    async def stream(self, messages, stop=None, run_manager=None, **kwargs):
        attempts.append([tool["function"]["name"] for tool in kwargs["tools"]])
        for part in outcomes[len(attempts) - 1]:
            if isinstance(part, Exception):
                raise part
            yield ChatGenerationChunk(message=AIMessageChunk(content=part))

    monkeypatch.setattr(ChatOpenAI, "_astream", stream)
    model = OpenAICompatibleChat(model="any", base_url=base_url, api_key=SecretStr("not-a-real-key"))
    texts = []
    try:
        async for part in model._astream(HISTORY, tools=[LARGE, *TOOLS]):
            texts.append(part.text)
    except BadRequestError:
        texts.append("failed")
    return texts, attempts


async def test_a_request_gemini_refuses_at_random_is_sent_again_without_the_tools_that_have_a_large_schema(monkeypatch):
    texts, attempts = await replies(monkeypatch, [[refusal()], [refusal()], ["hello"]])
    assert texts == ["hello"]
    assert attempts == [["large", "a", "b"], ["a", "b"], ["a", "b"]]


async def test_a_refused_request_is_sent_at_most_three_times(monkeypatch):
    texts, attempts = await replies(monkeypatch, [[refusal()]] * 4)
    assert (texts, len(attempts)) == (["failed"], 3)


@pytest.mark.parametrize(("outcome", "base_url", "expected"), [
    (["partial", refusal()], GEMINI, ["partial", "failed"]),
    ([refusal("reference to undefined schema at properties.value")], GEMINI, ["failed"]),
    ([refusal()], "https://api.openai.com/v1", ["failed"]),
], ids=["after output", "a named problem", "another endpoint"])
async def test_other_failures_are_not_sent_again(monkeypatch, outcome, base_url, expected):
    texts, attempts = await replies(monkeypatch, [outcome, ["again"]], base_url)
    assert (texts, len(attempts)) == (expected, 1)
