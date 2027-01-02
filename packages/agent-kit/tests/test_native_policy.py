import pytest
from langchain.agents import create_agent
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command

from ownbot_agent_kit.langgraph.approval import native_tool
from ownbot_agent_kit.langgraph.graph import create_chat_graph
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware

from adapter_contract import DONE, Script, call


@pytest.mark.parametrize("agent", [True, False], ids=["create_agent", "state_graph"])
@pytest.mark.parametrize("kind", ["read_only", "effect", None])
@pytest.mark.parametrize("policy, decision", [(None, True), (None, False), ("allow", True)])
async def test_native_policy(monkeypatch, agent, kind, policy, decision):
    monkeypatch.setenv("AGENT_TOOL_POLICY_MODE", "rules")
    bodies = []
    saver = InMemorySaver()

    @tool
    async def sample(title: str, token: str) -> str:
        """Record an invocation."""
        bodies.append(title)
        return "Recorded"

    tools = [native_tool(kind)(sample) if kind else sample]

    def build(responses):
        model = Script(responses=responses)
        if agent:
            return create_agent(model=model, tools=tools, checkpointer=saver,
                                middleware=[OwnBotMiddleware(policy=policy)])
        return create_chat_graph(model=model, prompt="Example", native_tools=tools,
                                 checkpointer=saver, policy=policy)

    config = {"configurable": {"thread_id": "sample"}}
    args = {"title": "private example", "token": "sample-credential"}
    graph = build([call("sample", args), DONE])
    result = await graph.ainvoke({"messages": [HumanMessage("Try it")]}, config)
    asks = policy != "allow" and kind != "read_only"
    if asks:
        [pending] = result["__interrupt__"]
        assert bodies == []
        assert pending.value["toolCallId"] == "native"
        prompt = pending.value["message"]
        assert "sample" in prompt and "title" in prompt
        assert all(value not in prompt for value in args.values())
        graph = build([DONE])
        result = await graph.ainvoke(Command(resume={pending.id: {"approved": decision}}), config)
    assert not result.get("__interrupt__")
    [message] = [m for m in result["messages"] if isinstance(m, ToolMessage)]
    if asks and not decision:
        assert "denied" in message.content
        assert bodies == []
    else:
        assert message.content == "Recorded"
        assert bodies == [args["title"]]


async def test_state_graph_tracks_each_parallel_approval_separately():
    bodies = []

    @tool
    async def save(title: str) -> str:
        """Save the approved title."""
        bodies.append(title)
        return "Saved"

    response = call("save", {"title": "first"}, "one")
    response.tool_calls.extend(call("save", {"title": "second"}, "two").tool_calls)
    graph = create_chat_graph(model=Script(responses=[response, DONE]), prompt="Sample",
                              checkpointer=InMemorySaver(), native_tools=[save], policy="ask")
    config = {"configurable": {"thread_id": "parallel"}}
    result = await graph.ainvoke({"messages": [HumanMessage("Save both")]}, config)
    pending = {item.value["toolCallId"]: item.id for item in result["__interrupt__"]}
    assert pending.keys() == {"one", "two"}
    assert pending["one"] != pending["two"]
    assert bodies == []
    result = await graph.ainvoke(Command(resume={
        pending["one"]: {"approved": True}, pending["two"]: {"approved": False},
    }), config)
    assert not result.get("__interrupt__")
    assert bodies == ["first"]
