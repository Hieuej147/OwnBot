import asyncio
import hmac
import json
from pathlib import Path
import subprocess
import sys
from threading import Lock
from types import SimpleNamespace

from ag_ui.core.events import (
    RunErrorEvent,
    RunFinishedCancelledOutcome,
    RunFinishedEvent,
    RunFinishedSuccessOutcome,
    RunStartedEvent,
    StepFinishedEvent,
    StepStartedEvent,
    TextMessageStartEvent,
)
import httpx
import pytest

from ownbot_agent_kit import AgentSettings, WireProfile, create_app
from ownbot_agent_kit.core import encoding

TOKEN = "transport-test-token" * 2
AUTH = {"Authorization": f"Bearer {TOKEN}"}
REQUEST = {"threadId": "thread", "runId": "run", "messages": []}


def test_ownbot_drops_cache_write_details_and_logs_once(monkeypatch, caplog):
    monkeypatch.setattr(encoding, "_cache_write_notice", Lock())
    for _ in range(3):
        usage = SimpleNamespace(cache_write_input_tokens=10)
        event = SimpleNamespace(type=SimpleNamespace(value="RUN_FINISHED"), outcome=None, usage=[usage])
        assert encoding.ownbot_event(event) is event
        assert usage.cache_write_input_tokens is None
    assert caplog.messages == ["OwnBot wire profile dropped cache-write usage detail"]


def frames(response):
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


class Agent:
    def __init__(self, mode="success"):
        self.mode = mode

    async def run(self, context):
        request = context.request
        identifiers = {"thread_id": request.thread_id, "run_id": request.run_id}
        if self.mode == "leading_error":
            yield RunErrorEvent(message=TOKEN)
            return
        yield RunStartedEvent(**identifiers, input=request, raw_event={"token": TOKEN})
        if self.mode == "exception":
            raise RuntimeError(TOKEN)
        if self.mode == "truncated":
            return
        if self.mode == "mismatched":
            identifiers["run_id"] = "another-run"
        if self.mode == "unclosed":
            yield TextMessageStartEvent(message_id="open", role="assistant")
        if self.mode == "step_again":
            # A model -> tool -> model loop enters the same graph node twice in one run.
            for _ in range(2):
                yield StepStartedEvent(step_name="model")
                yield StepFinishedEvent(step_name="model")
        if self.mode == "step_overlap":
            yield StepStartedEvent(step_name="model")
            yield StepStartedEvent(step_name="model")
            yield StepFinishedEvent(step_name="model")
        outcome = (RunFinishedCancelledOutcome() if self.mode == "cancelled"
                   else RunFinishedSuccessOutcome(pending_tool_call_ids=["pending"]))
        yield RunFinishedEvent(**identifiers, outcome=outcome)
        if self.mode == "late_error":
            yield RunErrorEvent(message=TOKEN)


def client(agent, **settings):
    app = create_app(agent, settings=AgentSettings(token=TOKEN, **settings))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def test_core_import_without_framework_or_http():
    directory = Path(__file__).parents[1] / "src"
    code = '''
import sys
sys.path.insert(0, sys.argv[1])
import ownbot_agent_kit
import ownbot_agent_kit.core.wire
import ownbot_agent_kit.context
import ownbot_agent_kit.lifecycle
import ownbot_agent_kit.lifecycle.reconcile
assert not {"fastapi", "langgraph", "langchain", "langchain_core",
            "ag_ui_langgraph", "ag_ui_a2ui_toolkit"} & sys.modules.keys()
'''
    subprocess.run([sys.executable, "-c", code, str(directory)], check=True)


def test_environment_secrets_and_checkpoint_scope():
    settings = AgentSettings.from_environment({"AGENT_TOKEN": TOKEN})
    assert TOKEN not in repr(settings)
    assert settings.checkpoint_id("thread") != settings.checkpoint_id("another")
    assert settings.checkpoint_id("thread") != settings.model_copy(update={
        "namespace": "other",
    }).checkpoint_id("thread")


async def test_auth_and_shape_fail_before_streaming():
    async with client(Agent()) as http:
        assert (await http.post("/", json=REQUEST)).status_code == 401
        assert (await http.post("/", json=REQUEST, headers={"Authorization": "Bearer wrong"})).status_code == 401
        assert (await http.post("/", json={**REQUEST, "runId": 1}, headers=AUTH)).status_code == 400
        assert (await http.post("/", json={**REQUEST, "tools": [{}]}, headers=AUTH)).status_code == 400
        assert (await http.post("/", json={**REQUEST, "messages": [
            {"id": "duplicate", "role": "user", "content": "one"},
            {"id": "duplicate", "role": "user", "content": "two"},
        ]}, headers=AUTH)).status_code == 400
        assert (await http.post("/", content="{}", headers=AUTH)).status_code == 415
        assert (await http.get("/health")).json() == {"status": "ok"}
        assert (await http.get("/docs")).status_code == 404
    async with client(Agent(), max_request_bytes=5) as http:
        assert (await http.post("/", json=REQUEST, headers=AUTH)).status_code == 413


@pytest.mark.parametrize("profile", [WireProfile.OWNBOT, WireProfile.AG_UI_1_0])
async def test_sse_profile_and_wire_identifiers(profile):
    async with client(Agent(), profile=profile) as http:
        result = await http.post("/", json=REQUEST, headers=AUTH)
    assert result.headers["content-type"].startswith("text/event-stream")
    assert result.text.count("\n\n") == 2
    start, finish = frames(result)
    assert start["runId"] == finish["runId"] == "run"
    assert start["threadId"] == finish["threadId"] == "thread"
    assert "rawEvent" not in start and "input" not in start
    if profile == WireProfile.OWNBOT:
        assert "protocolVersion" not in start
        assert finish["outcome"] == {"type": "success"}
    else:
        assert start["protocolVersion"] == "1.0"
        assert finish["outcome"]["pendingToolCallIds"] == ["pending"]


@pytest.mark.parametrize("profile", [WireProfile.OWNBOT, WireProfile.AG_UI_1_0])
async def test_a_finished_step_may_start_again_in_the_same_run(profile):
    async with client(Agent("step_again"), profile=profile) as http:
        result = await http.post("/", json=REQUEST, headers=AUTH)
    assert frames(result)[-1]["type"] == "RUN_FINISHED"


@pytest.mark.parametrize("mode", [
    "exception", "leading_error", "late_error", "unclosed", "mismatched", "truncated", "cancelled", "step_overlap",
])
async def test_failure_never_becomes_success_or_exposes_exception(mode, caplog):
    async with client(Agent(mode)) as http:
        result = await http.post("/", json=REQUEST, headers=AUTH)
    events = frames(result)
    assert events[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": "agent_failed"}
    assert all(event["type"] != "RUN_FINISHED" for event in events)
    assert TOKEN not in result.text + caplog.text


async def test_disconnect_releases_thread_lock_and_closes_generator():
    entered = asyncio.Event()
    exited = asyncio.Event()
    disconnect = asyncio.Event()
    sent = []

    class BlockingAgent:
        async def run(self, context):
            request = context.request
            ids = {"thread_id": request.thread_id, "run_id": request.run_id}
            try:
                yield RunStartedEvent(**ids)
                if request.thread_id == "thread":
                    entered.set()
                    await asyncio.Future()
                yield RunFinishedEvent(**ids)
            finally:
                if request.thread_id == "thread":
                    exited.set()

    app = create_app(BlockingAgent(), settings=AgentSettings(token=TOKEN))
    body = {"type": "http.request", "body": json.dumps(REQUEST).encode()}

    async def receive():
        if body:
            result = body.copy()
            body.clear()
            return result
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    task = asyncio.create_task(app({
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "method": "POST", "path": "/", "query_string": b"",
        "headers": [(b"content-type", b"application/json"), (b"authorization", f"Bearer {TOKEN}".encode())],
    }, receive, send))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
            assert (await http.post("/", json=REQUEST, headers=AUTH)).status_code == 409
            other = await http.post("/", json={**REQUEST, "threadId": "other"}, headers=AUTH)
            assert frames(other)[-1]["type"] == "RUN_FINISHED"
    finally:
        disconnect.set()
        await asyncio.wait_for(task, timeout=2)
    assert exited.is_set()
    assert all(b"RUN_FINISHED" not in frame.get("body", b"") for frame in sent)


def test_storage_key_survives_token_rotation_with_legacy_fallback():
    secret = "test-storage-key" * 3
    first = AgentSettings.from_environment({"AGENT_TOKEN": TOKEN, "AGENT_STORAGE_KEY": secret})
    second = AgentSettings(token="rotated-" + TOKEN, storage_key=secret)
    assert first.checkpoint_id("thread") == second.checkpoint_id("thread")
    assert first.checkpoint_id("thread") != first.checkpoint_id("second-thread")
    assert first.checkpoint_id("thread") != first.model_copy(update={"namespace": "other"}).checkpoint_id("thread")
    assert secret not in repr(first)
    legacy = AgentSettings(token=TOKEN)
    assert legacy.checkpoint_id("thread") == hmac.digest(TOKEN.encode(), b"\0\x06ownbotthread", "sha256").hex()
    with pytest.raises(ValueError):
        AgentSettings(token=TOKEN, storage_key="too short")


async def test_identity_and_forwarded_props_use_the_endpoint_and_auth():
    app = create_app(Agent(), settings=AgentSettings(token=TOKEN), path="/agent/",
                     identity={"name": "Example", "version": "1.0"}, host_tools=["ui_show"])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        assert (await http.get("/agent/info")).status_code == 401
        info = await http.get("/agent/info", headers=AUTH)
        assert info.status_code == 200
        assert info.json() == {
            "identity": {"name": "Example", "version": "1.0"},
            "custom": {"ownbot": {"hostTools": ["ui_show"]}},
        }
        assert (await http.delete("/agent/threads/thread", headers=AUTH)).status_code == 404
        invalid = await http.post("/agent/", headers=AUTH, json={
            **REQUEST, "forwardedProps": {"ownbot": {"conversationId": "thread", "purpose": "invalid"}},
        })
        assert invalid.status_code == 400
    with pytest.raises(ValueError):
        create_app(Agent(), settings=AgentSettings(token=TOKEN), identity={"name": "x" * (16 * 1024)})


@pytest.mark.parametrize("mode", ["success", "exception", "disconnect"])
async def test_control_runs_clean_up_and_keep_chat_data(mode):
    from langgraph.checkpoint.base import empty_checkpoint

    from ownbot_agent_kit.storage.memory import InMemoryStorage

    storage = InMemoryStorage()
    settings = AgentSettings(token=TOKEN)
    chat_key = settings.checkpoint_id("thread")
    await storage.store.aput((chat_key,), "chat", {"kept": True})
    contexts = []
    entered = asyncio.Event()
    disconnect = asyncio.Event()

    class ControlAgent:
        async def run(self, context):
            contexts.append(context)
            await storage.checkpointer.aput(
                {"configurable": {"thread_id": context.checkpoint_id, "checkpoint_ns": ""}},
                empty_checkpoint(), {"source": "input", "step": 0, "parents": {}}, {},
            )
            await storage.store.aput((context.conversation_key, "tools"), "control", {"value": True})
            entered.set()
            ids = {"thread_id": context.request.thread_id, "run_id": context.request.run_id}
            yield RunStartedEvent(**ids)
            if mode == "exception":
                raise RuntimeError(TOKEN)
            if mode == "disconnect":
                await asyncio.Future()
            yield RunFinishedEvent(**ids)

    app = create_app(ControlAgent(), settings=settings, storage=storage)
    request = {**REQUEST, "forwardedProps": {"ownbot": {"conversationId": "thread", "purpose": "control"}}}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        if mode == "disconnect":
            scope, receive, send = asgi_request(request, disconnect)
            task = asyncio.create_task(app(scope, receive, send))
            try:
                await asyncio.wait_for(entered.wait(), timeout=2)
                assert (await http.delete("/threads/thread", headers=AUTH)).status_code == 409
                rewritten = {**REQUEST, "threadId": "compacted",
                             "forwardedProps": {"ownbot": {"conversationId": "thread", "purpose": "chat"}}}
                assert (await http.post("/", headers=AUTH, json=rewritten)).status_code == 409
                assert (await http.delete("/threads/thread")).status_code == 401
            finally:
                disconnect.set()
                await asyncio.wait_for(task, timeout=2)
        else:
            response = await http.post("/", headers=AUTH, json=request)
            assert frames(response)[-1]["type"] == ("RUN_ERROR" if mode == "exception" else "RUN_FINISHED")
        [context] = contexts
        assert context.purpose == "control"
        assert context.conversation_id == "thread" and context.checkpoint_id != chat_key
        assert not await storage.store.asearch((context.conversation_key,))
        assert [item async for item in storage.checkpointer.alist(None)] == []
        assert await storage.store.aget((chat_key,), "chat") is not None
        assert (await http.delete("/threads/thread", headers=AUTH)).status_code == 204
        assert await storage.store.aget((chat_key,), "chat") is None


def asgi_request(request, disconnect, output=None):
    body = {"type": "http.request", "body": json.dumps(request).encode()}
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "method": "POST", "path": "/", "query_string": b"",
        "headers": [(b"content-type", b"application/json"), (b"authorization", AUTH["Authorization"].encode())],
    }

    async def receive():
        if body:
            result = body.copy()
            body.clear()
            return result
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if output is not None:
            await output(message)

    return scope, receive, send


async def test_keepalive_orders_frames_respects_backpressure_and_cleans_up_clock():
    tick = asyncio.Event()
    reached_gap = asyncio.Event()
    release_start = asyncio.Event()
    release_finish = asyncio.Event()
    heartbeat = asyncio.Event()
    sending_start = asyncio.Event()
    disconnect = asyncio.Event()
    chunks = []
    waiting_clocks = set()

    async def clock(interval):
        assert interval == 3
        task = asyncio.current_task()
        waiting_clocks.add(task)
        try:
            await tick.wait()
            tick.clear()
        finally:
            waiting_clocks.remove(task)

    class QuietAgent:
        async def run(self, context):
            ids = {"thread_id": "thread", "run_id": "run"}
            yield RunStartedEvent(**ids)
            reached_gap.set()
            await release_finish.wait()
            yield RunFinishedEvent(**ids)

    async def output(message):
        chunk = message.get("body", b"")
        if chunk:
            chunks.append(chunk)
        if b"RUN_STARTED" in chunk:
            sending_start.set()
            await release_start.wait()
        if chunk == b": keepalive\n\n":
            heartbeat.set()

    app = create_app(QuietAgent(), settings=AgentSettings(token=TOKEN), keepalive_interval=3, keepalive_wait=clock)
    scope, receive, send = asgi_request(REQUEST, disconnect, output)
    task = asyncio.create_task(app(scope, receive, send))
    try:
        await asyncio.wait_for(sending_start.wait(), timeout=2)
        assert not reached_gap.is_set()
        release_start.set()
        await asyncio.wait_for(reached_gap.wait(), timeout=2)
        tick.set()
        await asyncio.wait_for(heartbeat.wait(), timeout=2)
        release_finish.set()
        await asyncio.wait_for(task, timeout=2)
    finally:
        if not task.done():
            disconnect.set()
            await asyncio.wait_for(task, timeout=2)
    assert len(chunks) == 3
    assert b"RUN_STARTED" in chunks[0]
    assert chunks[1] == b": keepalive\n\n"
    assert b"RUN_FINISHED" in chunks[2]
    assert not waiting_clocks


def test_public_imports_remain_available():
    from ownbot_agent_kit import RunAgent, RunContext
    from ownbot_agent_kit.core import AgentSettings as CoreSettings
    from ownbot_agent_kit.core.wire import EventOrder, encode_run, read_request
    from ownbot_agent_kit.http import create_app as http_create_app
    from ownbot_agent_kit.langgraph import LangGraphAdapter, attach_host_tools, create_chat_graph
    from ownbot_agent_kit.langgraph.graph import ChatState
    from ownbot_agent_kit.langgraph.openai_compat import OpenAICompatibleChat
    from ownbot_agent_kit.models import OpenAICompatibleChat as Model

    assert http_create_app is create_app
    assert CoreSettings is AgentSettings
    assert Model is OpenAICompatibleChat
    assert all((RunAgent, RunContext, EventOrder, encode_run, read_request, LangGraphAdapter,
                attach_host_tools, create_chat_graph, ChatState))
