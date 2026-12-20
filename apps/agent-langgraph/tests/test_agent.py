import json

import httpx
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGenerationChunk
from langgraph.checkpoint.memory import InMemorySaver

from ownbot_agent.server import build_app
from ownbot_agent_kit import AgentSettings

TOKEN = "sample-fake-provider-token-long-enough"
USER = {"role": "user", "id": "question", "content": "Test request"}
HOST_TOOL = {
    "name": "ui_show", "description": "Show a surface",
    "parameters": {"type": "object", "properties": {}},
}


class FakeModel(FakeMessagesListChatModel):
    def bind_tools(self, tools, **kwargs):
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


def client(messages, **kwargs):
    app = build_app(
        settings=AgentSettings(token=TOKEN), model=FakeModel(responses=messages),
        checkpointer=InMemorySaver(), **kwargs,
    )
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://agent",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )


async def post(agent, *, messages, run="run", **body):
    response = await agent.post("/", json={
        "threadId": "thread", "runId": run, "messages": messages, **body,
    })
    assert response.status_code == 200
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def tool_call(name, id, arguments):
    return {"name": name, "args": arguments, "id": id}


def assistant_with_call(name, id, arguments):
    return {"id": "assistant", "role": "assistant", "toolCalls": [{
        "id": id, "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }]}


async def test_sample_streams_model_text():
    async with client([AIMessage(content="A response.")]) as agent:
        events = await post(agent, messages=[USER])
    assert events[0]["threadId"] == "thread"
    assert any(event.get("delta") == "A response." for event in events)
    assert events[-1]["type"] == "RUN_FINISHED"


async def test_host_call_requires_a_result_before_model_continuation():
    call = tool_call("ui_show", "call", {})
    async with client([AIMessage(content="", tool_calls=[call]), AIMessage(content="Host replied.")]) as agent:
        events = await post(agent, messages=[USER], tools=[HOST_TOOL])
        assert events[-1]["type"] == "RUN_FINISHED"
        assert any(event["type"] == "TOOL_CALL_END" and event["toolCallId"] == "call" for event in events)
        assert all(event["type"] != "TOOL_CALL_RESULT" for event in events)

        history = [USER, assistant_with_call("ui_show", "call", {})]
        missing = await post(agent, messages=history, run="missing", tools=[HOST_TOOL])
        assert missing[-1]["type"] == "RUN_ERROR"
        history.append({"id": "host-result", "role": "tool", "toolCallId": "call", "content": "shown"})
        complete = await post(agent, messages=history, run="continued", tools=[HOST_TOOL])
        assert any(event.get("delta") == "Host replied." for event in complete)
        assert complete[-1]["type"] == "RUN_FINISHED"


async def test_native_approval_resumes_with_denied_result():
    call = tool_call("delete_note", "delete", {"title": "Test"})
    async with client(
        [AIMessage(content="", tool_calls=[call]), AIMessage(content="I did not delete it.")],
        require_approval=True,
    ) as agent:
        events = await post(agent, messages=[USER])
        assert events[-1]["type"] == "RUN_FINISHED"
        [approval] = events[-1]["outcome"]["interrupts"]
        assert approval["toolCallId"] == "delete"
        history = [USER, assistant_with_call("delete_note", "delete", {"title": "Test"})]
        missing = await post(agent, messages=history, run="missing")
        assert missing[-1]["type"] == "RUN_ERROR"
        denied = await post(agent, messages=history, run="denied", resume=[{
            "interruptId": approval["id"], "status": "resolved", "payload": {"approved": False},
        }])
        assert any(event.get("content") == "Simulated deletion denied." for event in denied)
        assert denied[-1]["type"] == "RUN_FINISHED"


def host_result(call_id, content="shown"):
    return {"id": f"result-{call_id}", "role": "tool", "toolCallId": call_id, "content": content}


def next_user(content="Continue with this new request"):
    return {"id": "next-question", "role": "user", "content": content}


async def test_host_result_before_a_user_message_is_reconciled():
    call = tool_call("ui_show", "call", {})
    async with client([AIMessage(content="", tool_calls=[call]), AIMessage(content="Handled both.")]) as agent:
        assert (await post(agent, messages=[USER], tools=[HOST_TOOL]))[-1]["type"] == "RUN_FINISHED"
        events = await post(agent, run="steered", tools=[HOST_TOOL], messages=[
            USER, assistant_with_call("ui_show", "call", {}), host_result("call"), next_user(),
        ])
    assert any(event.get("delta") == "Handled both." for event in events)
    assert events[-1]["type"] == "RUN_FINISHED"


async def test_abandoned_host_call_absent_from_transcript_is_settled():
    call = tool_call("ui_show", "call", {})
    async with client([AIMessage(content="", tool_calls=[call]), AIMessage(content="New turn.")]) as agent:
        await post(agent, messages=[USER], tools=[HOST_TOOL])
        events = await post(agent, run="new-turn", messages=[USER, next_user()])
    assert any(event.get("delta") == "New turn." for event in events)
    assert events[-1]["type"] == "RUN_FINISHED"


async def test_parallel_host_calls_keep_real_results_and_close_only_missing_calls():
    calls = [tool_call("ui_show", id, {}) for id in ("answered", "missing")]
    replay = assistant_with_call("ui_show", "answered", {})
    replay["toolCalls"] += assistant_with_call("ui_show", "missing", {})["toolCalls"]
    seen = []

    class RecordingModel(FakeModel):
        async def _astream(self, messages, *args, **kwargs):
            seen.append([(message.type, getattr(message, "tool_call_id", None), message.content)
                         for message in messages])
            async for chunk in super()._astream(messages, *args, **kwargs):
                yield chunk

    app = build_app(settings=AgentSettings(token=TOKEN), checkpointer=InMemorySaver(),
                    model=RecordingModel(responses=[AIMessage(content="", tool_calls=calls), AIMessage(content="Done.")]))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as agent:
        await post(agent, tools=[HOST_TOOL], messages=[USER])
        events = await post(agent, run="partial", tools=[HOST_TOOL], messages=[
            USER, replay, host_result("answered"), next_user(),
        ])
    assert events[-1]["type"] == "RUN_FINISHED"
    first, second, user = seen[-1][-3:]
    assert first == ("tool", "answered", "shown")
    assert second[:2] == ("tool", "missing")
    assert "effect is unknown" in second[2]
    assert user[0] == "human"


async def test_new_turn_closes_native_approval_without_running_the_action():
    call = tool_call("delete_note", "delete", {"title": "Test"})
    async with client([AIMessage(content="", tool_calls=[call]), AIMessage(content="New turn.")],
                      require_approval=True) as agent:
        first = await post(agent, messages=[USER])
        [approval] = first[-1]["outcome"]["interrupts"]
        replay = assistant_with_call("delete_note", "delete", {"title": "Test"})
        events = await post(agent, run="abandon", messages=[USER, replay, next_user()])
        late = await post(agent, run="late", messages=[USER, replay], resume=[
            {"interruptId": approval["id"], "status": "resolved", "payload": {"approved": True}},
        ])
    assert events[-1]["type"] == "RUN_FINISHED"
    assert any(event.get("delta") == "New turn." for event in events)
    assert all(event.get("content") != "Simulated deletion of Test." for event in events + late)
    assert late[-1]["type"] == "RUN_ERROR"


async def test_restart_with_approval_returns_actionable_error_and_allows_a_new_turn():
    call = tool_call("delete_note", "delete", {"title": "Test"})
    async with client([AIMessage(content="", tool_calls=[call])], require_approval=True) as agent:
        interrupted = await post(agent, messages=[USER])
        [approval] = interrupted[-1]["outcome"]["interrupts"]
    async with client([AIMessage(content="New turn.")], require_approval=True) as agent:
        stale = await post(agent, run="stale", messages=[USER], resume=[
            {"interruptId": approval["id"], "status": "resolved", "payload": {"approved": True}},
        ])
        fresh = await post(agent, run="fresh", messages=[USER, next_user()])
    assert stale[-1]["code"] == "approval_unavailable"
    assert "new message" in stale[-1]["message"].lower()
    assert fresh[-1]["type"] == "RUN_FINISHED"


async def test_resume_rejects_wrong_partial_and_non_boolean_approval():
    calls = [tool_call("delete_note", id, {"title": id}) for id in ("one", "two")]
    async with client([AIMessage(content="", tool_calls=calls), AIMessage(content="No changes.")],
                      require_approval=True) as agent:
        interrupted = await post(agent, messages=[USER])
        first, second = interrupted[-1]["outcome"]["interrupts"]
        answers = [{"interruptId": approval["id"], "status": "resolved", "payload": {"approved": False}}
                   for approval in (first, second)]
        for run, attempted in [
            ("partial", answers[:1]),
            ("wrong", [answers[0], {**answers[1], "interruptId": "unknown"}]),
            ("non-bool", [answers[0], {**answers[1], "payload": {"approved": 1}}]),
        ]:
            result = await post(agent, run=run, messages=[USER, next_user()], resume=attempted)
            assert result[-1]["type"] == "RUN_ERROR"
        denied = await post(agent, run="deny", messages=[USER], resume=answers)
    assert denied[-1]["type"] == "RUN_FINISHED"
    assert {e["toolCallId"] for e in denied if e.get("content") == "Simulated deletion denied."} == {"one", "two"}


async def test_middleware_runs_native_siblings_and_leaves_host_call_pending():
    calls = [tool_call("count_words", "native", {"text": "two words"}), tool_call("ui_show", "host", {})]
    async with client([AIMessage(content="", tool_calls=calls), AIMessage(content="Continued.")]) as agent:
        first = await post(agent, messages=[USER], tools=[HOST_TOOL])
        assert first[-1]["type"] == "RUN_FINISHED"
        native_results = [event for event in first if event["type"] == "TOOL_CALL_RESULT"]
        assert [(event["toolCallId"], event["content"]) for event in native_results] == [("native", "2")]
        history = assistant_with_call("count_words", "native", {"text": "two words"})
        history["toolCalls"] += assistant_with_call("ui_show", "host", {})["toolCalls"]
        second = await post(agent, run="continue", tools=[HOST_TOOL], messages=[
            USER, history, host_result("native", "2"), host_result("host"),
        ])
    assert second[-1]["type"] == "RUN_FINISHED"
    assert any(event.get("delta") == "Continued." for event in second)


async def test_model_exception_and_private_message_are_absent_from_error_and_logs(caplog):
    private_text = "Sample private text in model exception"

    class FailingModel(FakeModel):
        async def _astream(self, messages, *args, **kwargs):
            raise RuntimeError(private_text)
            yield

    app = build_app(settings=AgentSettings(token=TOKEN),
                    model=FailingModel(responses=[]), checkpointer=InMemorySaver())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://agent",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as agent:
        events = await post(agent, messages=[{**USER, "content": private_text}])
    assert events[-1]["type"] == "RUN_ERROR"
    assert private_text not in json.dumps(events) + caplog.text
    assert "Agent run failed: RuntimeError" in caplog.text


async def test_a_tool_the_agent_was_not_given_is_answered_beside_a_host_call():
    alone = [tool_call("remember", "lost", {"text": "x"})]
    for calls, answered in ((alone, True), ([*alone, tool_call("ui_show", "host", {})], False)):
        async with client([AIMessage(content="", tool_calls=calls), AIMessage(content="Not possible.")]) as agent:
            events = await post(agent, messages=[USER], tools=[HOST_TOOL])
        [result] = [event for event in events if event["type"] == "TOOL_CALL_RESULT"]
        assert result["toolCallId"] == "lost" and "not a valid tool" in result["content"]
        assert events[-1]["type"] == "RUN_FINISHED"
        # A host call ends the request, so OwnBot can answer it.
        assert any(event.get("delta") == "Not possible." for event in events) is answered
