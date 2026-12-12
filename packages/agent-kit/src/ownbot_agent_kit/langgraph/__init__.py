from collections.abc import AsyncGenerator, Set
from contextlib import aclosing
from contextvars import ContextVar
import logging

from ag_ui.core.events import BaseEvent, EventType, RunFinishedSuccessOutcome
from ag_ui.core.types import RunAgentInput
from ag_ui_langgraph import LangGraphAgent
from langchain_core.messages import AIMessage, BaseMessage, RemoveMessage
from langgraph.graph.message import REMOVE_ALL_MESSAGES
from langgraph.graph.state import CompiledStateGraph

from ..core import RunContext
from .graph import attach_host_tools, create_chat_graph

_AGENT_RUNNING: ContextVar[bool] = ContextVar("ownbot_agent_running", default=False)


class _PrivateRunLogs(logging.Filter):
    def filter(self, record):
        return not _AGENT_RUNNING.get()


# Upstream logs can include model exceptions, messages and arguments.
logging.getLogger("ag_ui_langgraph.agent").addFilter(_PrivateRunLogs())


def _call_names(message: AIMessage) -> list[tuple[str | None, str]]:
    return [(call.get("id"), call["name"]) for call in message.tool_calls]


class _RequestAgent(LangGraphAgent):
    def get_stream_kwargs(self, input, subgraphs=False, version="v2", config=None, context=None, fork=None):
        kwargs = super().get_stream_kwargs(input, subgraphs, version, config, context, fork)
        # Checkpoint routing belongs to configurable, outside the application's graph context.
        if context is None:
            kwargs.pop("context", None)
        else:
            kwargs["context"] = context
        return kwargs

    def langgraph_default_merge_state(
        self, state: dict, messages: list[BaseMessage], input: RunAgentInput,
    ) -> dict:
        result = super().langgraph_default_merge_state({"messages": []}, messages, input)
        previous = {message.id: message for message in state.get("messages", ())}
        reconciled = []
        for message in messages:
            stored = previous.get(message.id)
            if isinstance(stored, AIMessage) and isinstance(message, AIMessage):
                # OwnBot replays a call it keeps private (a page's HTML) with its arguments removed. The
                # same calls by id and name are the agent's own, so its stored arguments stand.
                if _call_names(stored) == _call_names(message) and stored.content == message.content:
                    message = stored
            reconciled.append(message)
        result["messages"] = [RemoveMessage(id=REMOVE_ALL_MESSAGES), *reconciled]
        return result


class LangGraphAdapter:
    def __init__(
        self, *, name: str, graph: CompiledStateGraph, allowed_host_tools: Set[str] = frozenset(),
    ):
        if not graph.checkpointer:
            raise ValueError("The graph must be compiled with a checkpointer")
        self.graph = graph
        self.allowed_host_tools = frozenset(allowed_host_tools)
        self.agent = _RequestAgent(
            name=name, graph=graph, emit_raw_events=False, emit_interrupt_outcome=True,
            enable_legacy_on_interrupt_event=False, subagent_visibility="attributed",
        )

    async def run(self, context: RunContext) -> AsyncGenerator[BaseEvent, None]:
        incoming = context.request
        config = {"configurable": {"thread_id": context.checkpoint_id}}
        saved = await self.graph.aget_state(config)
        agent = self.agent.clone()
        interrupts = agent._interrupts_to_agui(saved.interrupts)
        expected = {item.id: item for item in interrupts}
        answers = {entry.interrupt_id: entry for entry in incoming.resume or ()}
        if expected.keys() != answers.keys():
            raise ValueError("Resume must answer every pending interrupt")
        for key, answer in answers.items():
            if expected[key].reason == "tool_call" and answer.status == "resolved":
                if not isinstance(answer.payload, dict) or type(answer.payload.get("approved")) is not bool:
                    raise ValueError("Tool approval requires a boolean decision")

        pending = set(saved.values.get("host_pending", ()))
        if pending:
            if answers:
                raise ValueError("Host tool continuation cannot resume a native interrupt")
            tail = []
            for message in reversed(incoming.messages):
                if message.role == "user":
                    break
                if message.role == "tool" and message.tool_call_id in pending:
                    tail.append(message.tool_call_id)
            if len(tail) != len(pending) or set(tail) != pending:
                raise ValueError("Continuation must contain every pending host tool result")

        props = incoming.forwarded_props if isinstance(incoming.forwarded_props, dict) else {}
        request = incoming.model_copy(update={
            "thread_id": context.checkpoint_id,
            "tools": [tool for tool in incoming.tools or () if tool.name in self.allowed_host_tools],
            "state": {},
            "forwarded_props": {"a2uiAction": props["a2uiAction"]} if "a2uiAction" in props else {},
        })
        token = _AGENT_RUNNING.set(True)
        try:
            async with aclosing(agent.run(request)) as stream:
                async for event in stream:
                    if event.type in (EventType.RUN_STARTED, EventType.RUN_FINISHED):
                        event.thread_id = incoming.thread_id
                    if event.type == EventType.RUN_FINISHED:
                        finished = await self.graph.aget_state(config)
                        host_calls = finished.values.get("host_pending", [])
                        if host_calls:
                            if event.outcome and event.outcome.type != "success":
                                raise ValueError("Cannot mix host tools with a native interrupt")
                            event.outcome = RunFinishedSuccessOutcome(pending_tool_call_ids=[
                                agent._resolve_public_tool_call_id(call_id) for call_id in host_calls
                            ])
                        elif event.outcome and event.outcome.type == "interrupt":
                            for item in event.outcome.interrupts:
                                item.metadata = None
                    if event.type == EventType.SUBAGENT_ERROR:
                        event.message = "Subagent run failed"
                    yield event
        finally:
            _AGENT_RUNNING.reset(token)


__all__ = ["LangGraphAdapter", "attach_host_tools", "create_chat_graph"]
