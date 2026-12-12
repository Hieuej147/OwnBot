import asyncio
import json
from pathlib import Path
import subprocess
import sys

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

TOKEN = "transport-test-token" * 2
AUTH = {"Authorization": f"Bearer {TOKEN}"}
REQUEST = {"threadId": "thread", "runId": "run", "messages": []}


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
    code = (
        "import sys; sys.path.insert(0, sys.argv[1]); import ownbot_agent_kit; "
        "assert not {'fastapi', 'langgraph', 'langchain', 'ag_ui_a2ui_toolkit'} & sys.modules.keys()"
    )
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
