import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import replace
import json

import httpx
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langsmith import tracing_context
from langsmith.run_trees import RunTree
from langsmith.utils import tracing_is_enabled
from openai import APIError
import pytest

from ownbot_agent_kit import CHAT_HOST_TOOLS, AgentSettings, WireProfile
from ownbot_agent_kit.storage.memory import InMemoryStorage
from research_agent.config import ResearchSettings
from research_agent.search import SearchResponse, SearchResult
from research_agent.server import build_app
from research_agent.team import research_roles

TOKEN = "sample-fake-provider-token-long-enough"
USER = {"role": "user", "id": "question", "content": "Research this"}
NEXT_USER = {"role": "user", "id": "new-question", "content": "Try again"}
HOST_TOOL = {"name": "ui_show", "description": "Show a surface",
             "parameters": {"type": "object", "properties": {}}}
LEAD = {"web_search", "list_sources", "save_report", "read_report", "request_more_budget", "write_todos", "task"}
ROLES = {
    "web_researcher": {"web_search", "news_search", "read_page", "note_source"},
    "document_reader": {"read_page", "read_pdf", "note_source"},
    "fact_checker": {"web_search", "read_page", "list_sources"},
    "data_analyst": {"calculate", "summarize_numbers", "list_sources"},
    "critic": {"list_sources", "read_report"},
}


class ScriptedModel(BaseChatModel):
    script: Callable[..., Awaitable[AIMessage]]
    fail_after_text: bool = False

    @property
    def _llm_type(self):
        return "scripted-research-test"

    def bind_tools(self, tools, **kwargs):
        names = [tool.name if hasattr(tool, "name") else tool.get("function", tool)["name"] for tool in tools]
        return self.bind(bound_tools=frozenset(names))

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        raise AssertionError("Research Lead should call the async model")

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        response = await self.script(messages, kwargs.get("bound_tools"))
        return ChatResult(generations=[ChatGeneration(message=response)])

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        response = await self.script(messages, kwargs.get("bound_tools"))
        if response.content:
            yield ChatGenerationChunk(message=AIMessageChunk(content=response.content))
            if self.fail_after_text:
                raise RuntimeError("private provider details")
        for index, call in enumerate(response.tool_calls):
            yield ChatGenerationChunk(message=AIMessageChunk(content="", tool_call_chunks=[{
                "name": call["name"], "id": call["id"], "args": "", "index": index,
            }]))
            yield ChatGenerationChunk(message=AIMessageChunk(content="", tool_call_chunks=[{
                "name": None, "id": None, "args": json.dumps(call["args"]), "index": index,
            }]))


class SearchFake:
    async def web(self, query, **options):
        return SearchResponse(results=[
            SearchResult(title=query, url="https://example.com", snippet="Synthetic hit", age=None),
        ])

    async def news(self, query, **options):
        return await self.web(query, **options)


def client(script, *, specialist=None, research=None, storage=None, fail_after_text=False, fetcher=None,
           settings=None):
    app = build_app(
        settings=settings or AgentSettings(token=TOKEN), model=ScriptedModel(script=script),
        subagent_model=ScriptedModel(script=specialist, fail_after_text=fail_after_text) if specialist else None,
        search=SearchFake(), research=research, storage=storage, fetcher=fetcher,
    )
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://agent",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )


async def post(agent, *, messages=None, run="run", thread="thread", **body):
    response = await agent.post("/", json={
        "threadId": thread, "runId": run, "messages": [USER] if messages is None else messages, **body,
    })
    assert response.status_code == 200, response.text
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def call(name, call_id, **kwargs):
    return {"name": name, "id": call_id, "args": kwargs}


def task(role, call_id=None):
    return call("task", call_id or role, subagent_type=role, description=role)


def calls(*tool_calls):
    return AIMessage(content="", tool_calls=list(tool_calls))


def wire_call(*tool_calls):
    return {"id": "assistant", "role": "assistant", "toolCalls": [{
        "id": item["id"], "type": "function",
        "function": {"name": item["name"], "arguments": json.dumps(item["args"])},
    } for item in tool_calls]}


def wire_result(call_id, content):
    return {"id": f"result-{call_id}", "role": "tool", "toolCallId": call_id, "content": content}


def outputs(events):
    return {event["toolCallId"]: event["content"] for event in events if event["type"] == "TOOL_CALL_RESULT"}


def assert_finished(events, text=None):
    assert events[-1]["type"] == "RUN_FINISHED", events
    if text:
        assert any(event.get("delta") == text for event in events)


async def test_simple_answer_has_no_delegation_and_tracing_is_disabled(monkeypatch):
    for name in ("LANGSMITH_TRACING", "LANGSMITH_TRACING_V2", "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2"):
        monkeypatch.setenv(name, "true")

    send_attempts = []

    def record_post(*args, **kwargs):
        send_attempts.append("posted")

    monkeypatch.setattr(RunTree, "post", record_post)

    async def leader(messages, tools):
        assert tools == LEAD
        assert not tracing_is_enabled()
        return AIMessage(content="A simple answer.")

    with tracing_context(enabled=True):
        async with client(leader) as agent:
            events = await post(agent)
    assert_finished(events, "A simple answer.")
    assert send_attempts == []
    assert not any(event["type"].startswith("SUBAGENT_") for event in events)


async def test_actual_subagents_overlap_and_keep_names_and_isolated_tool_sets():
    assert len({role.name for role in research_roles()}) == len(ROLES)
    entered = set()
    together = asyncio.Event()

    async def specialist(messages, tools):
        delegated = messages[-1].content
        assert len(messages) == 2  # own system prompt and delegated task
        assert messages[0].type == "system"
        assert tools == ROLES[delegated]
        assert not tracing_is_enabled()
        if delegated in {"web_researcher", "document_reader"}:
            entered.add(delegated)
            if len(entered) == 2:
                together.set()
            await together.wait()
        return AIMessage(content=f"Findings from {delegated}")

    async def leader(messages, tools):
        assert tools == LEAD | {"ui_show"}
        completed = {item.tool_call_id for item in messages if isinstance(item, ToolMessage)}
        if not completed:
            return calls(task("web_researcher"), task("document_reader"))
        if len(completed) == 2:
            return calls(*(task(role) for role in ("data_analyst", "fact_checker", "critic")))
        return AIMessage(content="Checked report.")

    async with client(leader, specialist=specialist) as agent:
        async with asyncio.timeout(5):
            events = await post(agent, tools=[HOST_TOOL])
    assert_finished(events, "Checked report.")
    starts = {event["subagentRunId"]: event for event in events if event["type"] == "SUBAGENT_STARTED"}
    assert {event["name"] for event in starts.values()} == set(ROLES)
    assert {event["subagentRunId"] for event in events if event["type"] == "SUBAGENT_FINISHED"} == starts.keys()
    for role in ROLES:
        assert any(event.get("delta") == f"Findings from {role}" and
                   starts[event["subagentRunId"]]["name"] == role for event in events)


@pytest.mark.parametrize("partial", [False, True])
async def test_failed_subagent_returns_safe_error_and_lead_continues(partial):
    async def specialist(messages, tools):
        if partial:
            return AIMessage(content="A partial finding.")
        raise RuntimeError("private provider details")

    async def leader(messages, tools):
        if not isinstance(messages[-1], ToolMessage):
            return calls(task("document_reader"))
        assert "could not complete" in messages[-1].content
        assert messages[-1].status == "error"
        return AIMessage(content="Partial answer.")

    async with client(leader, specialist=specialist, fail_after_text=partial) as agent:
        events = await post(agent)
    assert_finished(events, "Partial answer.")
    assert any(event["type"] == "SUBAGENT_ERROR" for event in events)
    assert "private provider details" not in json.dumps(events)


async def test_mixed_host_and_task_continuation_keeps_turn_budget():
    host_call = call("ui_show", "host")
    delegated = task("data_analyst")
    spend_again = task("critic")
    lead_calls = 0

    async def specialist(messages, tools):
        assert messages[-1].content == "data_analyst"
        return AIMessage(content="Numbers.")

    async def leader(messages, tools):
        nonlocal lead_calls
        lead_calls += 1
        if lead_calls == 1:
            return calls(delegated, host_call)
        if lead_calls == 2:
            assert any(isinstance(item, ToolMessage) and item.tool_call_id == "host" for item in messages)
            return calls(spend_again)
        assert "exhausted" in messages[-1].content
        return AIMessage(content="Host replied.")

    async with client(leader, specialist=specialist, research=replace(ResearchSettings(), tasks=1)) as agent:
        first = await post(agent, tools=[HOST_TOOL])
        assert_finished(first)
        assert lead_calls == 1
        assert outputs(first)["data_analyst"] == "Numbers."
        assert "host" not in outputs(first)
        second = await post(agent, run="continue", tools=[HOST_TOOL], messages=[
            USER, wire_call(delegated, host_call), wire_result("data_analyst", "Numbers."), wire_result("host", "shown"),
        ])
    assert_finished(second, "Host replied.")
    assert not any(event["type"] == "SUBAGENT_STARTED" for event in second)


@pytest.mark.parametrize("profile", [WireProfile.OWNBOT, WireProfile.AG_UI_1_0])
async def test_html_render_is_offered_directly_and_the_model_receives_the_host_receipt(profile):
    render = {"name": "html_render", "description": "Render an HTML page",
              "parameters": {"type": "object", "properties": {"html": {"type": "string"}}}}
    html = call("html_render", "render-page", title="Report", summary="Sample report", html="<h1>Report</h1>")

    async def leader(messages, tools):
        assert "html_render" in tools
        if not isinstance(messages[-1], ToolMessage):
            return calls(html)
        assert messages[-1].tool_call_id == "render-page"
        assert messages[-1].status == "success"
        assert json.loads(messages[-1].text)["status"] == "shown"
        return AIMessage(content="Report is ready.")

    async with client(leader, settings=AgentSettings(token=TOKEN, profile=profile)) as agent:
        identity = (await agent.get("/info")).json()
        assert "html_render" in identity["custom"]["ownbot"]["hostTools"]
        first = await post(agent, tools=[render])
        assert_finished(first)
        assert any(event["type"] == "TOOL_CALL_END" and event["toolCallId"] == "render-page" for event in first)
        if profile == WireProfile.AG_UI_1_0:
            assert first[-1]["outcome"]["pendingToolCallIds"] == ["render-page"]
        assert "render-page" not in outputs(first)
        second = await post(agent, run="continue", tools=[render], messages=[
            USER, wire_call(html), wire_result("render-page", '{"status":"shown"}'),
        ])
    assert_finished(second, "Report is ready.")


async def test_every_chat_host_tool_is_handed_back_to_ownbot_with_its_original_id():
    names = sorted(CHAT_HOST_TOOLS)
    prototypes = [{"name": name, "description": "Host test tool", "parameters": {"type": "object"}} for name in names]
    requests = [call(name, f"host-{index}") for index, name in enumerate(names)]

    async def leader(messages, tools):
        assert CHAT_HOST_TOOLS.issubset(tools)
        receipts = [message for message in messages if isinstance(message, ToolMessage)]
        if not receipts:
            return calls(*requests)
        assert [message.tool_call_id for message in receipts] == [item["id"] for item in requests]
        return AIMessage(content="The host answered every tool.")

    async with client(leader) as agent:
        first = await post(agent, tools=prototypes)
        assert_finished(first)
        assert {event["toolCallName"] for event in first if event["type"] == "TOOL_CALL_START"} == set(names)
        assert outputs(first) == {}
        second = await post(agent, run="continue", tools=prototypes, messages=[
            USER, wire_call(*requests), *(wire_result(item["id"], "Fixture receipt") for item in requests),
        ])
    assert_finished(second, "The host answered every tool.")


@pytest.mark.parametrize("approved", [True, False])
async def test_native_approval_replay_and_new_turn(approved):
    first_search = call("web_search", "first-search", query="first")
    approval = call("request_more_budget", "approval", reason="Check an additional source?")
    second_search = call("web_search", "second-search", query="second")
    new_search = call("web_search", "new-search", query="new")
    round_number = 0

    async def leader(messages, tools):
        nonlocal round_number
        round_number += 1
        if round_number <= 3:
            return calls([first_search, approval, second_search][round_number - 1])
        if round_number == 4:
            return AIMessage(content="Done.")
        if round_number == 5:
            return calls(new_search)
        return AIMessage(content="New turn.")

    storage = InMemoryStorage()
    async with client(leader, research=replace(ResearchSettings(), searches=1), storage=storage) as agent:
        initial = await post(agent)
        assert_finished(initial)
        [interrupt] = initial[-1]["outcome"]["interrupts"]
        assert interrupt["toolCallId"] == "approval"

        key = AgentSettings(token=TOKEN).checkpoint_id("thread")
        ledger = await storage.store.aget((key, "research_budget"), "current")
        assert ledger.value["grant"] is None and ledger.value["used"]["searches"] == 1
        resumed = await post(
            agent, run="resume", messages=[USER],
            resume=[{"interruptId": interrupt["id"], "status": "resolved", "payload": {"approved": approved}}],
        )
        assert_finished(resumed, "Done.")
        result = json.loads(outputs(resumed)["approval"])
        search_result = json.loads(outputs(resumed)["second-search"])
        if approved:
            assert result["approved"] is True
            assert "untrusted_results" in search_result
        else:
            assert "declined" in result["error"]
            assert "exhausted" in search_result["error"]

        renewed = await post(agent, run="new-turn", messages=[USER, NEXT_USER])
        assert_finished(renewed, "New turn.")
        assert "untrusted_results" in json.loads(outputs(renewed)["new-search"])
        ledger = await storage.store.aget((key, "research_budget"), "current")
        assert ledger.value["grant"] is None and ledger.value["turn"] == NEXT_USER["id"]


async def test_subagent_source_and_lead_report_are_deleted_through_kit():
    storage = InMemoryStorage()

    async def specialist(messages, tools):
        if isinstance(messages[-1], ToolMessage):
            assert json.loads(messages[-1].content)["id"] == "s1"
            return AIMessage(content="Registered [s1].")
        return calls(call("note_source", "note", url="https://example.com", title="Paper", note="Measured data."))

    async def leader(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(task("web_researcher"))
        if last.tool_call_id == "web_researcher":
            return calls(call("save_report", "report", title="Evidence", markdown="A finding [s1].", cited_ids=["s1"]))
        assert json.loads(last.content)["saved"]
        return AIMessage(content="Saved report.")

    async with client(leader, specialist=specialist, storage=storage) as agent:
        events = await post(agent, thread="checkpoint", forwardedProps={
            "ownbot": {"conversationId": "original", "purpose": "chat"},
        })
        assert_finished(events, "Saved report.")
        settings = AgentSettings(token=TOKEN)
        key = settings.checkpoint_id("original")
        assert await storage.store.aget((key, "research_sources"), "registry")
        assert await storage.store.aget((key, "research_report"), "latest")
        assert (await agent.delete("/threads/original")).status_code == 204
        assert not await storage.store.asearch((key,))
        assert not await storage.checkpointer.aget_tuple({
            "configurable": {"thread_id": settings.checkpoint_id("checkpoint")},
        })


async def test_document_continuation_spends_a_read():
    url = "https://example.com/notes"
    fetches = []

    class Fetcher:
        async def read(self, value, *, pdf):
            assert value == url and not pdf
            fetches.append(value)
            return value, b"abcdefghi", "text/plain"

    async def specialist(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(call("read_page", "document", url=url))
        reply = json.loads(last.content)
        if last.tool_call_id == "document":
            assert reply["untrusted_text"] == "abc"
            return calls(call("read_page", "continuation", url=url, offset=reply["next_offset"]))
        if last.tool_call_id == "continuation":
            assert reply["untrusted_text"] == "def"
            return calls(call("read_page", "over-budget", url=url, offset=reply["next_offset"]))
        assert "exhausted" in reply["error"]
        return AIMessage(content="Read two chunks.")

    async def leader(messages, tools):
        if any(isinstance(message, ToolMessage) for message in messages):
            return AIMessage(content="Finished.")
        return calls(task("document_reader"))

    settings = replace(ResearchSettings(), reads=2, text_chars=3)
    async with client(leader, specialist=specialist, research=settings, fetcher=Fetcher()) as agent:
        events = await post(agent)
    assert_finished(events, "Finished.")
    assert fetches == [url, url]


async def test_deployment_routes_and_default_request_limit():
    async def leader(messages, tools):
        pytest.fail("The oversized body should never reach the model")

    async with client(leader) as agent:
        health = await agent.get("/health", headers={"Authorization": ""})
        assert health.status_code == 200 and health.json() == {"status": "ok"}
        assert (await agent.get("/info", headers={"Authorization": ""})).status_code == 401
        info = await agent.get("/info")
        assert info.status_code == 200 and info.json()["identity"]["name"] == "Research Lead"
        assert (await agent.delete("/threads/deployment-check")).status_code == 204

        async def over_limit():
            for _ in range(16):
                yield b" " * (1024 * 1024)
            yield b" "

        response = await agent.post("/", content=over_limit(), headers={"Content-Type": "application/json"})
        assert response.status_code == 413


async def test_rotated_bearer_token_preserves_conversation_namespace():
    storage = InMemoryStorage()
    storage_key = "test-storage-key-for-token-rotation"
    rotated_token = "new-synthetic-token-after-rotation"
    original = AgentSettings(token=TOKEN, storage_key=storage_key)
    rotated = AgentSettings(token=rotated_token, storage_key=storage_key)

    async def leader(messages, tools):
        return AIMessage(content="Ready.")

    key = original.checkpoint_id("deployment-check")
    await storage.store.aput((key, "deployment_test"), "record", {"value": "preserve until deleted"})
    async with client(leader, settings=rotated, storage=storage) as agent:
        assert (await agent.delete("/threads/deployment-check")).status_code == 401
        assert await storage.store.aget((key, "deployment_test"), "record") is not None
        deleted = await agent.delete(
            "/threads/deployment-check", headers={"Authorization": f"Bearer {rotated_token}"},
        )
        assert deleted.status_code == 204
    assert await storage.store.aget((key, "deployment_test"), "record") is None


async def test_specialist_called_as_tool_gets_repair_without_spending_budget():
    async def specialist(messages, tools):
        assert tools == ROLES["fact_checker"]
        return AIMessage(content="One claim checked against the original study.")

    async def leader(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(call("fact_checker", "wrong", claims=["Claim"], task="Check it"))
        if last.tool_call_id == "wrong":
            assert last.status == "error"
            assert 'Call task with subagent_type set to "fact_checker" and provide a description.' in last.content
            assert "claims were not independently checked" in last.content
            return calls(task("fact_checker"))
        assert last.content == "One claim checked against the original study."
        return AIMessage(content="Finished.")

    async with client(leader, specialist=specialist, research=replace(ResearchSettings(), tasks=1)) as agent:
        events = await post(agent)
    assert_finished(events)
    assert [event["name"] for event in events if event["type"] == "SUBAGENT_STARTED"] == ["fact_checker"]


async def test_unknown_tool_keeps_the_usual_repair_message():
    async def leader(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(call("example_unknown", "unknown"))
        assert last.status == "error"
        assert json.loads(last.content)["error"] == "The tool rejected its arguments or is unavailable."
        return AIMessage(content="Finished.")

    async with client(leader) as agent:
        assert_finished(await post(agent))


@pytest.mark.parametrize("outcome", ["success", "failed", "refused"])
async def test_report_records_only_a_successful_fact_check_from_this_turn(outcome):
    check = task("fact_checker")
    save = call("save_report", "save", title="Sample", markdown='{"keep":"this text"}', cited_ids="[]")
    read = call("read_report", "read")
    expected = outcome == "success"

    async def specialist(messages, tools):
        if outcome == "failed":
            raise http_status(429)
        if outcome == "refused":
            return AIMessage(content="CHECK_NOT_COMPLETED")
        return AIMessage(content="The study independently corroborates the claim.")

    async def leader(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(save) if last.id == NEXT_USER["id"] else calls(check)
        if last.tool_call_id == "fact_checker":
            assert (last.status == "success") == expected
            if not expected:
                assert "claims were not independently checked" in last.content
            return calls(save)
        if last.tool_call_id == "save":
            saved = json.loads(last.content)
            assert saved["saved"] and saved["cited_ids"] == []
            assert ("instruction" in saved) == (not saved["fact_checked"])
            return calls(read)
        assert json.loads(last.content)["markdown"] == '{"keep":"this text"}'
        return AIMessage(content="Finished.")

    async with client(leader, specialist=specialist) as agent:
        first = await post(agent)
        assert_finished(first)
        assert json.loads(outputs(first)["save"])["fact_checked"] is expected
        assert json.loads(outputs(first)["read"])["fact_checked"] is expected
        # The old fact-check result may still be in chat history.
        second = await post(agent, messages=[USER, NEXT_USER], run="new-turn", thread="thread")
    assert_finished(second)
    assert json.loads(outputs(second)["save"])["fact_checked"] is False
    assert json.loads(outputs(second)["read"])["fact_checked"] is False


async def test_native_list_repair_revalidates_the_whole_argument_object():
    async def specialist(messages, tools):
        last = messages[-1]
        if not isinstance(last, ToolMessage):
            return calls(call("summarize_numbers", "bad", numbers='["private test value"]'))
        if last.tool_call_id == "bad":
            assert json.loads(last.content)["error"] == "Check tool arguments: numbers must be a list of numbers."
            return calls(call("summarize_numbers", "good", numbers="[2,4]"))
        assert json.loads(last.content)["mean"] == 3
        return AIMessage(content="The mean is three.")

    async def leader(messages, tools):
        return AIMessage(content="Finished.") if isinstance(messages[-1], ToolMessage) else calls(task("data_analyst"))

    async with client(leader, specialist=specialist) as agent:
        assert_finished(await post(agent))


def http_status(status):
    request = httpx.Request("POST", "https://model.example")
    return httpx.HTTPStatusError("private model text", request=request,
                                 response=httpx.Response(status, request=request))


@pytest.mark.parametrize(("status", "code"), [
    (401, "model_access"), (402, "model_access"), (403, "model_access"),
    (400, "model_rejected"), (503, "model_unavailable"),
])
async def test_concurrent_model_failures_keep_their_own_codes(status, code, caplog):
    entered = {429: asyncio.Event(), status: asyncio.Event()}

    async def leader(messages, tools):
        current = int(messages[-1].content)
        entered[current].set()
        for gate in entered.values():
            await gate.wait()
        raise http_status(current)

    async with client(leader) as agent:
        rate, other = await asyncio.wait_for(asyncio.gather(
            post(agent, messages=[{**USER, "content": "429"}], thread="rate"),
            post(agent, messages=[{**USER, "content": str(status)}], thread="other"),
        ), timeout=5)

    assert rate[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": "model_rate_limited"}
    assert other[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": code}
    assert "private model text" not in json.dumps([rate, other]) + caplog.text
    assert sum("Agent run failed: HTTPStatusError" in record.message for record in caplog.records) == 2
    assert f"HTTP {status}) ({code})" in caplog.text


async def test_a_recovered_model_error_and_a_tool_status_do_not_classify_the_run(caplog):
    from langchain.agents import create_agent
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.tools import tool

    from ownbot_agent_kit import create_app
    from ownbot_agent_kit.langgraph import LangGraphAdapter

    attempts = 0

    class RetryModel(AgentMiddleware):
        async def awrap_model_call(self, request, handler):
            try:
                return await handler(request)
            except httpx.HTTPStatusError:
                return await handler(request)

    class ToolFailure(Exception):
        status_code = 429

    @tool
    async def fail_tool():
        """Fail with a sample tool exception."""
        raise ToolFailure("private tool text")

    async def leader(messages, tools):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise http_status(429)
        return calls(call("fail_tool", "tool"))

    storage = InMemoryStorage()
    graph = create_agent(model=ScriptedModel(script=leader), middleware=[RetryModel()], tools=[fail_tool],
                         checkpointer=storage.checkpointer, store=storage.store)
    app = create_app(LangGraphAdapter(name="failure-test", graph=graph, storage=storage),
                     settings=AgentSettings(token=TOKEN))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as agent:
        events = await post(agent)

    assert attempts == 2
    assert events[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": "agent_failed"}
    assert "ToolFailure (HTTP 429) (agent_failed)" in caplog.text
    assert "private tool text" not in caplog.text + json.dumps(events)


@pytest.mark.parametrize(("code", "expected"), [
    ("429", "model_rate_limited"), (503, "model_unavailable"), ("context_length_exceeded", "agent_failed"), (None, "agent_failed"),
])
async def test_model_failure_reported_inside_the_stream(code, expected):
    async def leader(messages, tools):
        raise APIError("private model text", httpx.Request("POST", "https://model.example"), body={"code": code})

    async with client(leader) as agent:
        events = await post(agent)
    assert events[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": expected}


@pytest.mark.parametrize("failure", [httpx.ReadTimeout, httpx.ConnectError])
async def test_model_transport_failure_is_unavailable(failure):
    async def leader(messages, tools):
        raise failure("private transport detail")

    async with client(leader) as agent:
        events = await post(agent)
    assert events[-1] == {"type": "RUN_ERROR", "message": "Agent run failed", "code": "model_unavailable"}


async def test_a_long_run_outlasts_the_default_step_limit_of_the_protocol_library():
    def rounds(messages):
        return sum(isinstance(message, ToolMessage) for message in messages)

    async def specialist(messages, tools):
        done = rounds(messages)
        return calls(call("list_sources", f"child-{done}")) if done < 15 else AIMessage(content="Checked.")

    async def leader(messages, tools):
        done = rounds(messages)
        if done == 0:
            return calls(task("fact_checker"))
        return calls(call("list_sources", f"lead-{done}")) if done < 15 else AIMessage(content="Finished.")

    async with client(leader, specialist=specialist) as agent:
        events = await post(agent)
    assert_finished(events)
    assert outputs(events)["fact_checker"] == "Checked."
