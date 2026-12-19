import asyncio
from contextlib import asynccontextmanager
import json
import os
import sys
from uuid import uuid4

from ag_ui.core.events import RunFinishedEvent, RunStartedEvent
import httpx
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from langchain_core.outputs import ChatGenerationChunk
from langchain_core.tools import tool
from langgraph.checkpoint.base import empty_checkpoint
from langgraph.graph import StateGraph
from langgraph.prebuilt import ToolRuntime
import pytest

from ownbot_agent_kit import AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter, attach_host_tools
from ownbot_agent_kit.langgraph.approval import request_approval
from ownbot_agent_kit.langgraph.graph import ChatState
from ownbot_agent_kit.storage import (
    ConversationStorageConflict, ConversationStorageUnavailable, storage_from_environment,
)
from ownbot_agent_kit.storage.memory import InMemoryStorage

TOKEN = "sample-postgres-test-token" * 2
SETTINGS = AgentSettings(token=TOKEN, storage_key="sample-postgres-storage-key" * 2)
DATABASE_URL = "postgresql://example.invalid/agent_test"


def test_memory_is_default_and_ownbot_database_settings_are_ignored():
    assert isinstance(storage_from_environment(SETTINGS, {"DATABASE_URL": DATABASE_URL}), InMemoryStorage)


def test_postgres_requires_a_storage_key():
    with pytest.raises(RuntimeError, match="Set AGENT_STORAGE_KEY") as error:
        storage_from_environment(AgentSettings(token=TOKEN), {"AGENT_DATABASE_URL": DATABASE_URL})
    assert DATABASE_URL not in str(error.value)


def test_postgres_requires_the_optional_extra(monkeypatch):
    monkeypatch.setitem(sys.modules, "ownbot_agent_kit.storage.postgres", None)
    with pytest.raises(RuntimeError, match="Install the postgres extra") as error:
        storage_from_environment(SETTINGS, {"AGENT_DATABASE_URL": DATABASE_URL})
    assert DATABASE_URL not in str(error.value)


@pytest.fixture
async def make_storage():
    url = os.environ.get("AGENT_KIT_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set AGENT_KIT_TEST_DATABASE_URL to a separate Postgres test database")

    from psycopg import AsyncConnection, Error, sql
    from psycopg.conninfo import conninfo_to_dict, make_conninfo

    try:
        params = conninfo_to_dict(url)
    except Error:
        pytest.fail("Invalid AGENT_KIT_TEST_DATABASE_URL", pytrace=False)
    if not params.get("dbname", "").endswith("_test"):
        pytest.fail("AGENT_KIT_TEST_DATABASE_URL must name a database ending in _test", pytrace=False)

    from ownbot_agent_kit.storage.postgres import PostgresStorage

    schema = f"agent_kit_test_{uuid4().hex}"
    identifier = sql.Identifier(schema)
    try:
        admin = await AsyncConnection.connect(url, autocommit=True)
    except Error:
        pytest.fail("Could not connect to AGENT_KIT_TEST_DATABASE_URL", pytrace=False)
    async with admin:
        cursor = await admin.execute("SELECT current_database()")
        if not (await cursor.fetchone())[0].endswith("_test"):
            pytest.fail("The connected database name must end in _test", pytrace=False)
        await admin.execute(sql.SQL("CREATE SCHEMA {}").format(identifier))
        instances = []
        try:
            scoped_url = make_conninfo(url, options=f"{params.get('options', '')} -c search_path={schema}")

            def create(**pool_sizes):
                storage = PostgresStorage(scoped_url, **pool_sizes)
                instances.append(storage)
                return storage

            yield create
        finally:
            try:
                for storage in reversed(instances):
                    await storage.close()
            finally:
                await admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(identifier))


@asynccontextmanager
async def lease(storage, conversation_key):
    release = await storage.run_lock.try_acquire(conversation_key)
    assert release is not None
    try:
        with release.scope():
            yield
    finally:
        await release()


def graph_config(checkpoint_id):
    return {"configurable": {"thread_id": checkpoint_id, "checkpoint_ns": ""}}


async def put_checkpoint(storage, checkpoint_id):
    config = graph_config(checkpoint_id)
    checkpoint = empty_checkpoint()
    message = HumanMessage("Sample remembered message", id="sample")
    version = storage.checkpointer.get_next_version(None, None)
    checkpoint["channel_values"] = {"messages": [message]}
    checkpoint["channel_versions"] = {"messages": version}
    await storage.checkpointer.aput(
        config, checkpoint, {"source": "input", "step": 0, "parents": {}}, {"messages": version},
    )
    return message


async def ownership(storage, checkpoint_id):
    async with storage._pool.connection() as connection:
        cursor = await connection.execute("""
            SELECT conversation_key FROM ownbot_agent_checkpoints WHERE checkpoint_id = %s
            """, (checkpoint_id,))
        row = await cursor.fetchone()
    return None if row is None else row["conversation_key"]


async def test_checkpoint_and_tool_data_survive_restart(make_storage):
    first = make_storage()
    await first.open()
    async with lease(first, "conversation"):
        await first.track_checkpoint("conversation", "checkpoint")
        message = await put_checkpoint(first, "checkpoint")
        await first.store.aput(("conversation", "tools"), "ledger", {"entries": ["Sample"]})
    await first.close()

    restarted = make_storage()
    await restarted.open()
    assert await ownership(restarted, "checkpoint") == "conversation"
    checkpoint = await restarted.checkpointer.aget(graph_config("checkpoint"))
    assert checkpoint["channel_values"]["messages"] == [message]
    assert (await restarted.store.aget(("conversation", "tools"), "ledger")).value == {"entries": ["Sample"]}


def client(app):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://agent",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )


def events(response):
    assert response.status_code == 200
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


async def test_pending_approval_can_resume_after_restart(make_storage):
    class FakeModel(FakeMessagesListChatModel):
        def bind_tools(self, tools, **kwargs):
            return self

        async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
            [response] = self.responses
            yield ChatGenerationChunk(message=AIMessageChunk(
                content=response.content,
                tool_call_chunks=[
                    {"name": call["name"], "id": call["id"], "args": json.dumps(call["args"]), "index": index}
                    for index, call in enumerate(response.tool_calls)
                ],
                chunk_position="last",
            ))

    effects = []

    @tool
    async def save_note(runtime: ToolRuntime) -> str:
        """Save a sample note after approval."""
        if request_approval(runtime, "Save the sample note?"):
            effects.append("saved")
        return "Decision recorded"

    def app_for(storage, response):
        builder = StateGraph(ChatState)
        attach_host_tools(builder, model=FakeModel(responses=[response]), prompt="Sample", native_tools=[save_note])
        graph = builder.compile(checkpointer=storage.checkpointer, store=storage.store)
        adapter = LangGraphAdapter(name="approval-test", graph=graph, storage=storage)
        return create_app(adapter, settings=SETTINGS)

    user = {"role": "user", "id": "request", "content": "Save a note"}
    call = {"name": "save_note", "id": "save-call", "args": {}}
    paused = app_for(make_storage(), AIMessage(content="", tool_calls=[call]))
    async with paused.router.lifespan_context(paused), client(paused) as http:
        result = events(await http.post("/", json={"threadId": "chat", "runId": "first", "messages": [user]}))
        assert result[-1]["type"] == "RUN_FINISHED"
        [approval] = result[-1]["outcome"]["interrupts"]
        assert effects == []

    resumed = app_for(make_storage(), AIMessage(content="Finished"))
    assistant = {"id": "assistant", "role": "assistant", "toolCalls": [{
        "id": approval["toolCallId"], "type": "function", "function": {"name": "save_note", "arguments": "{}"},
    }]}
    async with resumed.router.lifespan_context(resumed), client(resumed) as http:
        result = events(await http.post("/", json={
            "threadId": "chat", "runId": "second", "messages": [user, assistant],
            "resume": [{"interruptId": approval["id"], "status": "resolved", "payload": {"approved": True}}],
        }))
        assert result[-1]["type"] == "RUN_FINISHED"
        assert effects == ["saved"]


async def test_deletion_covers_compaction_and_complete_namespace_segments(make_storage):
    storage = make_storage()
    await storage.open()
    async with lease(storage, "chat"):
        for checkpoint_id in ("first", "compacted"):
            await storage.track_checkpoint("chat", checkpoint_id)
            await put_checkpoint(storage, checkpoint_id)
        await storage.store.aput(("chat",), "base", {"keep": False})
        await storage.store.aput(("chat", "tools", "ledger"), "nested", {"keep": False})
    async with lease(storage, "chat-more"):
        await storage.track_checkpoint("chat-more", "other-checkpoint")
        await put_checkpoint(storage, "other-checkpoint")
        await storage.store.aput(("chat-more", "tools"), "item", {"keep": True})

    async with lease(storage, "chat"):
        await storage.delete_conversation("chat")
        await storage.delete_conversation("chat")
    for checkpoint_id in ("first", "compacted"):
        assert await storage.checkpointer.aget(graph_config(checkpoint_id)) is None
        assert await ownership(storage, checkpoint_id) is None
    assert not await storage.store.asearch(("chat",))
    assert await storage.checkpointer.aget(graph_config("other-checkpoint")) is not None
    assert await ownership(storage, "other-checkpoint") == "chat-more"
    assert (await storage.store.aget(("chat-more", "tools"), "item")).value == {"keep": True}


async def test_deletion_can_retry_after_checkpoints_are_deleted(make_storage, monkeypatch):
    storage = make_storage()
    await storage.open()
    async with lease(storage, "chat"):
        await storage.track_checkpoint("chat", "checkpoint")
        await put_checkpoint(storage, "checkpoint")
        await storage.store.aput(("chat", "notes"), "item", {"keep": False})

        async def fail_search(*args, **kwargs):
            raise ConversationStorageUnavailable("Injected failure")

        with monkeypatch.context() as patch:
            patch.setattr(type(storage.store), "asearch", fail_search)
            with pytest.raises(ConversationStorageUnavailable):
                await storage.delete_conversation("chat")
        assert await storage.checkpointer.aget(graph_config("checkpoint")) is None
        assert await ownership(storage, "checkpoint") == "chat"
        assert await storage.store.aget(("chat", "notes"), "item") is not None

        await storage.delete_conversation("chat")
        assert await ownership(storage, "checkpoint") is None
        assert await storage.store.aget(("chat", "notes"), "item") is None


async def test_tracking_conflict_is_atomic_between_instances(make_storage):
    first, second = make_storage(), make_storage()
    await first.open()
    await second.open()
    start = asyncio.Event()

    async def register(storage, conversation):
        await start.wait()
        try:
            await storage.track_checkpoint(conversation, "shared")
        except ConversationStorageConflict:
            return None
        return conversation

    tasks = [asyncio.create_task(register(first, "first")), asyncio.create_task(register(second, "second"))]
    start.set()
    results = await asyncio.gather(*tasks)
    [owner] = [result for result in results if result is not None]
    assert await ownership(first, "shared") == owner
    await second.track_checkpoint(owner, "shared")


async def test_lock_excludes_other_instances_and_fences_writes_after_connection_loss(make_storage):
    first, second = make_storage(max_size=2), make_storage(max_size=2)
    await first.open()
    await second.open()
    async with lease(first, "chat"):
        assert await second.run_lock.try_acquire("chat") is None
        with pytest.raises(ConversationStorageUnavailable):
            await first.run_lock.try_acquire("at-capacity")
        await first.store.aput(("chat",), "item", {"value": 1})

        async with first._pool.connection() as owner:
            backend = owner.info.backend_pid
        # Borrow the spare pool slot without changing the connection bound to this run.
        async with second._pool.connection() as connection:
            cursor = await connection.execute("SELECT pg_terminate_backend(%s, 5000) AS stopped", (backend,))
            assert (await cursor.fetchone())["stopped"]
        assert await first.run_lock.try_acquire("chat") is None
        async with lease(second, "chat"):
            await second.store.aput(("chat",), "item", {"value": 2})
            with pytest.raises(ConversationStorageUnavailable, match="Agent storage operation failed"):
                await first.store.aput(("chat",), "item", {"value": 3})
    async with lease(first, "chat"):
        assert (await first.store.aget(("chat",), "item")).value == {"value": 2}


async def test_two_instances_can_open_an_empty_schema_concurrently(make_storage):
    first, second = make_storage(), make_storage()
    barrier = asyncio.Barrier(2)

    async def open_storage(storage):
        await barrier.wait()
        await storage.open()

    await asyncio.gather(open_storage(first), open_storage(second))
    async with lease(first, "chat"):
        await first.track_checkpoint("chat", "checkpoint")
        await put_checkpoint(first, "checkpoint")
    assert await ownership(second, "checkpoint") == "chat"
    assert await second.checkpointer.aget(graph_config("checkpoint")) is not None


@pytest.mark.parametrize("mode", ["success", "failure", "cleanup_failure", "disconnect"])
async def test_control_stream_leaves_no_checkpoint_or_store_data(make_storage, mode, monkeypatch):
    storage = make_storage()
    entered = asyncio.Event()
    controls = []
    if mode == "cleanup_failure":
        delete = storage.delete_conversation
        failed = False

        async def fail_once(key):
            nonlocal failed
            if not failed:
                failed = True
                raise ConversationStorageUnavailable("Injected failure")
            await delete(key)

        monkeypatch.setattr(storage, "delete_conversation", fail_once)

    class ControlAgent:
        async def run(self, context):
            controls.append(context.checkpoint_id)
            await put_checkpoint(storage, context.checkpoint_id)
            await storage.store.aput((context.conversation_key, "tools"), "item", {"temporary": True})
            ids = {"thread_id": context.request.thread_id, "run_id": context.request.run_id}
            yield RunStartedEvent(**ids)
            entered.set()
            if mode == "failure":
                raise ValueError("Injected failure")
            if mode == "disconnect":
                await asyncio.Future()
            yield RunFinishedEvent(**ids)

    app = create_app(ControlAgent(), settings=SETTINGS, storage=storage)
    async with app.router.lifespan_context(app), client(app) as http:
        task = asyncio.create_task(http.post("/", json={
            "threadId": "chat", "runId": "control", "messages": [],
            "forwardedProps": {"ownbot": {"conversationId": "chat", "purpose": "control"}},
        }))
        if mode == "disconnect":
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                assert (await http.delete("/threads/chat")).status_code == 409
            finally:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
        else:
            result = events(await task)
            if mode == "success":
                assert result[-1]["type"] == "RUN_FINISHED"
            else:
                assert result[-1]["type"] == "RUN_ERROR"
                assert result[-1]["code"] == "agent_failed"
                assert result[-1]["message"] == "Agent run failed"
        [control] = controls
        assert await ownership(storage, control) is None
        assert await storage.checkpointer.aget(graph_config(control)) is None
        assert not await storage.store.asearch((control,))


async def test_startup_cleans_abandoned_controls_but_skips_active_runs(make_storage):
    first = make_storage()
    await first.open()

    async def write_control(key):
        await first.track_checkpoint(key, key)
        await put_checkpoint(first, key)
        await first.store.aput((key, "nested"), "item", {"temporary": True})

    async with lease(first, "abandoned-chat"):
        await write_control("control-abandoned")
    async with lease(first, "active-chat"):
        await write_control("control-active")
        second = make_storage()
        await second.open()
        assert await ownership(second, "control-abandoned") is None
        assert await second.checkpointer.aget(graph_config("control-abandoned")) is None
        assert not await second.store.asearch(("control-abandoned",))
        assert await ownership(second, "control-active") == "control-active"
        assert await second.checkpointer.aget(graph_config("control-active")) is not None
        assert await second.store.aget(("control-active", "nested"), "item") is not None
