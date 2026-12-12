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
