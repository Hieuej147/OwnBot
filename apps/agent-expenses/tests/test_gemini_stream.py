"""The real OpenAI-compatible model against a Gemini-shaped stream (no HTTP leaves the test)."""
import json

import httpx
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.store.memory import InMemoryStore
from pydantic import SecretStr

from expense_agent.server import build_app
from ownbot_agent_kit import AgentSettings
from ownbot_agent_kit.langgraph.openai_compat import SKIP_THOUGHT_SIGNATURE, OpenAICompatibleChat

TOKEN = "expense-fake-provider-token-long-enough"
GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai/"
QUESTION = {"questions": [{"id": "e2", "question": "Khoản 30 USD trả anh Nam thuộc nhóm nào?"}]}
ASK_USER = {
    "name": "ask_user", "description": "Ask the person a question",
    "parameters": {"type": "object", "properties": {"questions": {"type": "array"}}},
}


def sse(*deltas: dict) -> bytes:
    """Chat completion chunks the way Gemini streams them: a tool call's name and whole arguments in one
    delta, without an index."""
    frames = [
        {"id": "gemini", "object": "chat.completion.chunk", "created": 1, "model": "gemini-3.8-flash",
         "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
        for delta in deltas
    ]
    frames.append({"id": "gemini", "object": "chat.completion.chunk", "created": 1, "model": "gemini-3.8-flash",
                   "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})
    return "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames).encode() + b"data: [DONE]\n\n"


def gemini_model(requests: list[dict]) -> OpenAICompatibleChat:
    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse({
            "role": "assistant",
            "tool_calls": [{"id": "call_ask", "type": "function",
                            "function": {"name": "ask_user", "arguments": json.dumps(QUESTION)}}],
        }))

    return OpenAICompatibleChat(
        model="gemini-3.8-flash", base_url=GEMINI, api_key=SecretStr("not-a-real-key"), max_retries=0,
        http_async_client=httpx.AsyncClient(transport=httpx.MockTransport(answer)),
    )


async def test_a_host_tool_call_streamed_in_one_gemini_chunk_reaches_ownbot_with_its_arguments():
    requests: list[dict] = []
    app = build_app(settings=AgentSettings(token=TOKEN), model=gemini_model(requests),
                    checkpointer=InMemorySaver(), store=InMemoryStore())
    history = [
        {"role": "user", "id": "q1", "content": "Tổng kết chi tiêu"},
        {"id": "a1", "role": "assistant", "toolCalls": [
            {"id": "sum", "type": "function", "function": {"name": "summarize_expenses", "arguments": "{}"}}]},
        {"id": "r1", "role": "tool", "toolCallId": "sum", "content": "{}"},
        {"role": "user", "id": "q2", "content": "Ghi 30 USD trả anh Nam, hỏi tôi danh mục"},
    ]
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as agent:
        response = await agent.post("/", json={"threadId": "t", "runId": "r", "messages": history, "tools": [ASK_USER]})
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]

    assert events[-1]["type"] == "RUN_FINISHED"
    args = "".join(e["delta"] for e in events if e["type"] == "TOOL_CALL_ARGS" and e["toolCallId"] == "call_ask")
    assert json.loads(args) == QUESTION
    # The replayed call of an earlier turn carries the signature Gemini requires.
    replayed = [call for message in requests[0]["messages"] if message["role"] == "assistant" for call in message["tool_calls"]]
    assert replayed and all(call["extra_content"]["google"]["thought_signature"] == SKIP_THOUGHT_SIGNATURE for call in replayed)


TOOL_CALL = {
    "name": "tool_call", "description": "Run a tool by id",
    "parameters": {"type": "object", "properties": {"id": {"type": "string"}, "arguments": {"type": "object"}}},
}
PAGE_CALL = {"id": "ownbot.html_render", "arguments": {"title": "Chúc ngủ ngon", "summary": "A card.", "html": "<p>Chúc ngủ ngon</p>"}}


async def test_the_model_sees_its_own_host_tool_arguments_after_ownbot_redacts_them():
    requests: list[dict] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        delta = ({"role": "assistant", "tool_calls": [{"id": "call_page", "type": "function",
                  "function": {"name": "tool_call", "arguments": json.dumps(PAGE_CALL)}}]}
                 if len(requests) == 1 else {"role": "assistant", "content": "Done."})
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse(delta))

    model = OpenAICompatibleChat(
        model="gemini-3.8-flash", base_url=GEMINI, api_key=SecretStr("not-a-real-key"), max_retries=0,
        http_async_client=httpx.AsyncClient(transport=httpx.MockTransport(answer)),
    )
    app = build_app(settings=AgentSettings(token=TOKEN), model=model, checkpointer=InMemorySaver(), store=InMemoryStore())
    question = {"role": "user", "id": "q1", "content": "Show a good-night card"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as agent:
        first = await agent.post("/", json={"threadId": "t", "runId": "r1", "messages": [question], "tools": [TOOL_CALL]})
        events = [json.loads(line[6:]) for line in first.text.splitlines() if line.startswith("data: ")]
        start = next(e for e in events if e["type"] == "TOOL_CALL_START")
        # OwnBot keeps a page's HTML out of the stored call and replays it with empty arguments.
        redacted = json.dumps({"id": "ownbot.html_render", "arguments": {}})
        second = await agent.post("/", json={"threadId": "t", "runId": "r2", "tools": [TOOL_CALL], "messages": [
            question,
            {"id": start["parentMessageId"], "role": "assistant", "toolCalls": [
                {"id": start["toolCallId"], "type": "function", "function": {"name": "tool_call", "arguments": redacted}}]},
            {"id": "r-page", "role": "tool", "toolCallId": start["toolCallId"],
             "content": json.dumps({"surfaceId": "6f9a314b-a5d4-4437-9619-06b4f70ec306", "revision": 1, "status": "shown"})},
        ]})

    assert second.status_code == 200 and len(requests) == 2
    replayed = [call for message in requests[1]["messages"] if message["role"] == "assistant" for call in message["tool_calls"]]
    assert [json.loads(call["function"]["arguments"]) for call in replayed] == [PAGE_CALL]
