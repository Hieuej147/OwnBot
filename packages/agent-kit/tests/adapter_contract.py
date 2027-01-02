"""Subclass TestAdapter with an adapter fixture returning a factory and scripted calls."""
import json

import httpx
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk
import pytest

from ownbot_agent_kit import AgentSettings
from ownbot_agent_kit.core.run_context import RunContext
from ownbot_agent_kit.core.wire import EVENT, EventOrder, read_request
from ownbot_agent_kit.storage.memory import InMemoryStorage

TOKEN = "sample-adapter-contract-token-long-enough"
SETTINGS = AgentSettings(token=TOKEN, max_request_bytes=8192)
USER = {"role": "user", "id": "wire-question", "content": "Example request"}
DONE = AIMessage(content="Finished.")


def call(name, args, identifier="native"):
    return AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": identifier}])


class Script(FakeMessagesListChatModel):
    offered: list = []

    def bind_tools(self, tools, **kwargs):
        self.offered.append({t.name if hasattr(t, "name") else t.get("function", t)["name"] for t in tools})
        return self

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        return self._generate(messages, stop=stop, **kwargs)

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        reply = self.responses[self.i]
        self.i += 1
        yield ChatGenerationChunk(message=AIMessageChunk(
            content=reply.content, chunk_position="last",
            tool_call_chunks=[{"name": c["name"], "id": c["id"], "args": json.dumps(c["args"]), "index": i}
                              for i, c in enumerate(reply.tool_calls)],
        ))


async def run(http, thread="wire-thread", run_id="wire-run", **kwargs):
    body = {"threadId": thread, "runId": run_id, "messages": [USER], **kwargs}
    response = await http.post("/", json=body)
    assert response.status_code == 200
    request = read_request(json.dumps(body).encode(), SETTINGS.profile)
    order = EventOrder(RunContext(request, SETTINGS.checkpoint_id(thread), SETTINGS.profile))
    frames = [line[6:] for line in response.text.splitlines() if line.startswith("data: ")]
    for frame in frames:
        order.check(EVENT.validate_json(frame))
    events = [json.loads(frame) for frame in frames]
    assert events[0]["type"] == "RUN_STARTED"
    assert events[-1]["type"] == "RUN_FINISHED"
    return events


class TestAdapter:
    @pytest.fixture
    async def connect(self, adapter, monkeypatch):
        monkeypatch.setenv("AGENT_TOOL_POLICY_MODE", "rules")
        factory, native, approval = adapter
        storage = InMemoryStorage()
        model = Script(responses=[])
        app = factory(settings=SETTINGS, storage=storage, model=model)
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent",
        ) as http:
            http.headers["Authorization"] = f"Bearer {TOKEN}"
            yield http, storage, model, native, approval

    async def test_access(self, connect):
        http, *_ = connect
        info = await http.get("/info")
        assert info.status_code == 200
        assert all(info.json()["identity"][key] for key in ("name", "version", "description"))
        assert "ui_show" in info.json()["custom"]["ownbot"]["hostTools"]
        assert (await http.post("/", content=b"x" * (SETTINGS.max_request_bytes + 1), headers={"Content-Type": "application/json"})).status_code == 413
        del http.headers["Authorization"]
        for headers in ({}, {"Authorization": "Bearer invalid"}):
            for method, path in (("GET", "/info"), ("POST", "/"), ("DELETE", "/threads/chat")):
                assert (await http.request(method, path, headers=headers)).status_code == 401

    async def test_reply_and_delete(self, connect):
        http, storage, model, *_ = connect
        model.responses.extend([DONE, DONE])
        configs = []
        for thread in ("original", "compacted"):
            events = await run(http, thread, f"run-{thread}", forwardedProps={
                "ownbot": {"conversationId": "chat", "purpose": "chat"},
            })
            assert any(e.get("delta") == "Finished." for e in events)
            assert any(m["id"] == USER["id"] for e in events if e["type"] == "MESSAGES_SNAPSHOT"
                       for m in e["messages"])
            config = {"configurable": {"thread_id": SETTINGS.checkpoint_id(thread)}}
            assert await storage.checkpointer.aget_tuple(config)
            configs.append(config)
        assert (await http.delete("/threads/chat")).status_code == 204
        for config in configs:
            assert await storage.checkpointer.aget_tuple(config) is None

    async def test_native_and_resume(self, connect):
        http, _, model, native, approval = connect
        model.responses.extend([native, *approval, DONE])
        events = await run(http)
        assert any(e["type"] == "TOOL_CALL_RESULT" and e["toolCallId"] == "native" for e in events)
        [pending] = events[-1]["outcome"]["interrupts"]
        assert pending["toolCallId"] == "effect"
        resumed = await run(http, run_id="resume", resume=[{
            "interruptId": pending["id"], "status": "resolved", "payload": {"approved": True},
        }])
        assert any(e["type"] == "TOOL_CALL_RESULT" and e["toolCallId"] == "effect" for e in resumed)
        assert any(e.get("delta") == "Finished." for e in resumed)

    @pytest.mark.parametrize("name", ["ui_show", "unknown_host"])
    async def test_host(self, connect, name):
        http, _, model, *_ = connect
        model.responses.extend([call(name, {}, "host"), DONE])
        events = await run(http, tools=[{"name": name, "description": "Example", "parameters": {"type": "object"}}])
        assert (name in model.offered[0]) == (name == "ui_show")
        assert any(e["type"] == "TOOL_CALL_END" and e["toolCallId"] == "host" for e in events)
        results = [e for e in events if e["type"] == "TOOL_CALL_RESULT" and e["toolCallId"] == "host"]
        if name == "ui_show":
            assert not results
        else:
            assert "not a valid tool" in results[0]["content"]
