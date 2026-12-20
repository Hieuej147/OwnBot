import json

import httpx2 as httpx  # The HTTP client of the pinned openai package.
import pytest

from ownbot_agent_kit.models import model_from_environment


@pytest.fixture
def environment(monkeypatch):
    for name, value in {
        "AGENT_LLM_MODEL": "fake", "AGENT_LLM_BASE_URL": "https://llm.invalid/v1", "AGENT_LLM_API_KEY": "not-a-real-key",
        "LANGSMITH_TRACING": "", "LANGCHAIN_TRACING_V2": "",
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("AGENT_LLM_MAX_RETRIES", raising=False)
    return monkeypatch


async def calls_until_answer(environment):
    calls = []

    async def answer(self, request, **options):
        calls.append(request)
        if len(calls) < 3:
            return httpx.Response(429, headers={"retry-after-ms": "1"}, json={"error": {"message": "busy"}}, request=request)
        chunk = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "fake",
                 "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]}
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, request=request,
                              text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n")

    environment.setattr(httpx.AsyncClient, "send", answer)
    try:
        text = "".join([str(chunk.content) async for chunk in model_from_environment().astream("hi")])
    except Exception as error:
        return len(calls), type(error).__name__
    return len(calls), text


async def test_rate_limited_request_is_repeated_only_when_configured(environment):
    assert await calls_until_answer(environment) == (1, "OpenAIRateLimitError")
    environment.setenv("AGENT_LLM_MAX_RETRIES", "3")
    assert await calls_until_answer(environment) == (3, "ok")


@pytest.mark.parametrize("value", ["-1", "11", "many"])
def test_rejects_an_unsafe_retry_count(environment, value):
    environment.setenv("AGENT_LLM_MAX_RETRIES", value)
    with pytest.raises(RuntimeError, match="AGENT_LLM_MAX_RETRIES"):
        model_from_environment()
