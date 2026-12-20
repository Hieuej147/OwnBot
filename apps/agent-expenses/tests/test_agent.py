import json

import httpx
import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.store.memory import InMemoryStore

from expense_agent.server import build_app
from ownbot_agent_kit import AgentSettings

TOKEN = "expense-fake-provider-token-long-enough"
USER = {"role": "user", "id": "question", "content": "Phở 45k, Grab 50k"}
ASK_USER = {
    "name": "ask_user", "description": "Ask the person a question",
    "parameters": {"type": "object", "properties": {"questions": {"type": "array"}}},
}


class FakeModel(FakeMessagesListChatModel):
    """Replays scripted answers and records what each model call was given."""

    seen: list = []

    def bind_tools(self, tools, **kwargs):
        self.seen.append(sorted(getattr(tool, "name", None) or tool["function"]["name"] for tool in tools))
        return self

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        return self._generate(messages, stop=stop, **kwargs)

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        response = self.responses[self.i]
        self.i += 1
        yield ChatGenerationChunk(message=AIMessageChunk(
            content=response.content,
            tool_call_chunks=[
                {"name": call["name"], "id": call["id"], "args": json.dumps(call["args"]), "index": index}
                for index, call in enumerate(response.tool_calls)
            ],
            chunk_position="last",
        ))


def client(responses, store=None, checkpointer=None, **kwargs):
    model = FakeModel(responses=responses, seen=[])
    app = build_app(
        settings=AgentSettings(token=TOKEN), model=model,
        checkpointer=checkpointer or InMemorySaver(), store=store or InMemoryStore(), **kwargs,
    )
    agent = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://agent",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    return agent, model


async def post(agent, *, messages, run="run", thread="thread", **body):
    response = await agent.post("/", json={"threadId": thread, "runId": run, "messages": messages, **body})
    assert response.status_code == 200
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def call(name, id, args):
    return {"name": name, "args": args, "id": id}


def assistant_with_call(name, id, args):
    return {"id": f"assistant-{id}", "role": "assistant", "toolCalls": [{
        "id": id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)},
    }]}


def tool_results(events):
    return {event["toolCallId"]: json.loads(event["content"]) for event in events if event["type"] == "TOOL_CALL_RESULT"}


RECORD = {"items": [
    {"description": "Phở", "amount": "45000", "category": "food"},
    {"description": "Grab", "amount": "50000"},
]}


async def test_records_expenses_and_summarizes_them_in_the_same_thread():
    agent, _ = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)]),
        AIMessage(content="Đã ghi 2 khoản."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "sum", {})]),
        AIMessage(content="Tổng 95.000 VND."),
    ])
    async with agent:
        first = await post(agent, messages=[USER])
        assert first[-1]["type"] == "RUN_FINISHED"
        added = tool_results(first)["rec"]
        assert [entry["id"] for entry in added["added"]] == ["e1", "e2"]
        assert added["uncategorized"] == ["e2"]

        history = [USER, assistant_with_call("record_expenses", "rec", RECORD),
                   {"id": "rec-result", "role": "tool", "toolCallId": "rec", "content": json.dumps(added)},
                   {"id": "a1", "role": "assistant", "content": "Đã ghi 2 khoản."},
                   {"id": "q2", "role": "user", "content": "Tổng bao nhiêu?"}]
        second = await post(agent, messages=history, run="second")
        summary = tool_results(second)["sum"]
        assert summary["currencies"] == {"VND": {"total": "95000", "categories": {"food": "45000", "uncategorized": "50000"}}}
        assert any(event.get("delta") == "Tổng 95.000 VND." for event in second)


async def test_ledgers_are_kept_per_thread():
    store = InMemoryStore()
    agent, _ = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)]), AIMessage(content="Done."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "sum", {})]), AIMessage(content="Empty."),
    ], store=store)
    async with agent:
        await post(agent, messages=[USER], thread="one")
        other = await post(agent, messages=[{"role": "user", "id": "q", "content": "Total?"}], thread="two", run="other")
    assert tool_results(other)["sum"]["count"] == 0


async def test_invalid_items_are_refused_without_touching_the_ledger():
    bad = {"items": [{"description": "Phở", "amount": "-1"}]}
    agent, _ = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "bad", bad)]),
        AIMessage(content="That amount is invalid."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "sum", {})]),
        AIMessage(content="Nothing recorded."),
    ])
    async with agent:
        events = await post(agent, messages=[USER])
        assert events[-1]["type"] == "RUN_FINISHED"
        # The validation error goes back to the model as the tool's error message.
        [refusal] = [message for event in events if event["type"] == "MESSAGES_SNAPSHOT"
                     for message in event["messages"] if message.get("toolCallId") == "bad"]
        assert "greater than 0" in refusal["content"]
        history = [USER, {"id": "a", "role": "assistant", "content": "That amount is invalid."},
                   {"id": "q2", "role": "user", "content": "Total?"}]
        summary = tool_results(await post(agent, messages=history, run="second"))["sum"]
    assert summary["count"] == 0


async def test_unclear_category_is_asked_through_ownbot_and_then_set():
    question = {"questions": [{"id": "e2", "question": "Grab 50.000 VND thuộc nhóm nào?"}]}
    agent, model = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)]),
        AIMessage(content="", tool_calls=[call("ask_user", "ask", question)]),
        AIMessage(content="", tool_calls=[call("set_expense_category", "set", {"expense_id": "e2", "category": "transport"})]),
        AIMessage(content="Đã xếp Grab vào transport."),
    ])
    async with agent:
        events = await post(agent, messages=[USER], tools=[ASK_USER])
        assert events[-1]["type"] == "RUN_FINISHED"
        # The host tool call goes to OwnBot: the agent ends its turn without a result for it.
        assert any(event["type"] == "TOOL_CALL_END" and event["toolCallId"] == "ask" for event in events)
        assert "ask" not in tool_results(events)
        assert "ask_user" in model.seen[0]
        added = tool_results(events)["rec"]

        history = [USER, assistant_with_call("record_expenses", "rec", RECORD),
                   {"id": "rec-result", "role": "tool", "toolCallId": "rec", "content": json.dumps(added)},
                   assistant_with_call("ask_user", "ask", question),
                   {"id": "ask-result", "role": "tool", "toolCallId": "ask", "content": "transport"}]
        resumed = await post(agent, messages=history, run="answered", tools=[ASK_USER])
        assert tool_results(resumed)["set"] == {"updated": "e2", "category": "transport"}
        assert resumed[-1]["type"] == "RUN_FINISHED"


async def test_unadvertised_host_tools_are_not_offered():
    agent, model = client([AIMessage(content="Hello.")])
    async with agent:
        await post(agent, messages=[USER], tools=[{"name": "delete_everything", "description": "x", "parameters": {"type": "object"}}])
    assert model.seen[0] == ["record_expenses", "remove_expense", "set_expense_category", "summarize_expenses"]


async def test_removal_waits_for_approval_and_keeps_the_expense_when_declined():
    agent, _ = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)]), AIMessage(content="Done."),
        AIMessage(content="", tool_calls=[call("remove_expense", "del", {"expense_id": "e1"})]),
        AIMessage(content="Kept it."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "sum", {})]), AIMessage(content="Two left."),
    ], require_approval=True)
    async with agent:
        added = tool_results(await post(agent, messages=[USER]))["rec"]
        base = [USER, assistant_with_call("record_expenses", "rec", RECORD),
                {"id": "rec-result", "role": "tool", "toolCallId": "rec", "content": json.dumps(added)},
                {"id": "a1", "role": "assistant", "content": "Done."},
                {"id": "q2", "role": "user", "content": "Xoá phở"}]
        asked = await post(agent, messages=base, run="remove")
        [approval] = asked[-1]["outcome"]["interrupts"]
        assert approval["toolCallId"] == "del"
        assert "Phở" in approval["message"]
        history = [*base, assistant_with_call("remove_expense", "del", {"expense_id": "e1"})]
        declined = await post(agent, messages=history, run="declined", resume=[{
            "interruptId": approval["id"], "status": "resolved", "payload": {"approved": False},
        }])
        assert "declined" in tool_results(declined)["del"]["error"]
        after = [*history, {"id": "del-result", "role": "tool", "toolCallId": "del", "content": "declined"},
                 {"id": "a2", "role": "assistant", "content": "Kept it."},
                 {"id": "q3", "role": "user", "content": "Total?"}]
        summary = tool_results(await post(agent, messages=after, run="after"))["sum"]
    assert summary["count"] == 2


def conversation(*, purpose="chat"):
    return {"ownbot": {"conversationId": "thread", "purpose": purpose}}


async def test_compaction_preserves_ledger_and_delete_removes_all_checkpoints():
    saver, store = InMemorySaver(), InMemoryStore()
    agent, _ = client([
        AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)]), AIMessage(content="Recorded."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "sum", {})]), AIMessage(content="Seen."),
        AIMessage(content="", tool_calls=[call("summarize_expenses", "empty", {})]), AIMessage(content="Empty."),
    ], checkpointer=saver, store=store)
    settings = AgentSettings(token=TOKEN)
    original = {"configurable": {"thread_id": settings.checkpoint_id("thread")}}
    compacted = {"configurable": {"thread_id": settings.checkpoint_id("compacted")}}
    async with agent:
        first = await post(agent, messages=[USER], forwardedProps=conversation())
        assert first[-1]["type"] == "RUN_FINISHED"
        after_compaction = await post(agent, run="compact", thread="compacted", messages=[USER],
                                      forwardedProps=conversation())
        assert tool_results(after_compaction)["sum"]["count"] == 2
        assert await saver.aget_tuple(original) is not None
        assert await saver.aget_tuple(compacted) is not None

        assert (await agent.delete("/threads/thread")).status_code == 204
        assert (await agent.delete("/threads/thread")).status_code == 204
        assert await saver.aget_tuple(original) is None
        assert await saver.aget_tuple(compacted) is None
        assert not await store.asearch((settings.checkpoint_id("thread"),))
        after_delete = await post(agent, run="deleted", messages=[USER], forwardedProps=conversation())
    assert tool_results(after_delete)["empty"]["count"] == 0


@pytest.mark.parametrize("fail", [False, True])
async def test_control_checkpoints_and_business_data_are_ephemeral(fail):
    saver, store = InMemorySaver(), InMemoryStore()
    responses = [AIMessage(content="", tool_calls=[call("record_expenses", "rec", RECORD)])]
    if not fail:
        responses.append(AIMessage(content="Recorded."))
    agent, _ = client(responses, store=store, checkpointer=saver)
    async with agent:
        events = await post(agent, messages=[USER], forwardedProps=conversation(purpose="control"))
    assert events[-1]["type"] == ("RUN_ERROR" if fail else "RUN_FINISHED")
    assert [item async for item in saver.alist(None)] == []
    assert not await store.asearch(())


async def test_a_tool_the_agent_was_not_given_is_answered_and_the_turn_continues():
    for name in ("get_weather", "remember"):  # unknown everywhere, and allowed but not offered this turn
        agent, _ = client([
            AIMessage(content="", tool_calls=[call(name, "lost", {})]), AIMessage(content="I cannot do that here."),
        ])
        async with agent:
            events = await post(agent, messages=[USER], tools=[ASK_USER])
        [result] = [event for event in events if event["type"] == "TOOL_CALL_RESULT"]
        assert result["toolCallId"] == "lost" and "not a valid tool" in result["content"]
        assert events[-1]["type"] == "RUN_FINISHED"
        assert any(event.get("delta") == "I cannot do that here." for event in events)
