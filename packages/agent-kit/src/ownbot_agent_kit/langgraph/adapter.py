from collections.abc import AsyncGenerator, Set
from contextlib import aclosing
from contextvars import ContextVar
import logging
import re

from ag_ui.core.events import BaseEvent, EventType, RunFinishedSuccessOutcome
from ag_ui.core.types import RunAgentInput
from ag_ui_langgraph import LangGraphAgent
from ag_ui_langgraph.interrupts import DEFAULT_RESUME_SENTINEL_CANCELLED
from httpx import HTTPStatusError, NetworkError, TimeoutException
from langchain_core.callbacks import AsyncCallbackHandler
from langchain_core.exceptions import (
    ModelAPIError, ModelAuthenticationError, ModelConnectionError, ModelInvalidRequestError,
    ModelNotFoundError, ModelPermissionDeniedError, ModelRateLimitError, ModelTimeoutError,
)
from langchain_core.messages import BaseMessage, HumanMessage, RemoveMessage
from langgraph.graph import END
from langgraph.graph.message import REMOVE_ALL_MESSAGES
from langgraph.graph.state import CompiledStateGraph
from langgraph.types import Command

from ..context import LEGACY_DESCRIPTIONS
from ..core import AgentSettings, RunContext
from ..core.run_context import ResumeUnavailable
from ..storage import ConversationStorage
from ..storage.memory import InMemoryStorage
from .history import reconcile_history
from .inputs import CONVERSATION_KEY, request_input

_AGENT_RUNNING: ContextVar[bool] = ContextVar("ownbot_agent_running", default=False)
logger = logging.getLogger(__name__)


def _http_status(error: Exception | None) -> int | None:
    status = error.response.status_code if isinstance(error, HTTPStatusError) else getattr(error, "status_code", None)
    if type(status) is int:
        return status
    # A provider that has started to stream can only report a failure in the stream, as the error's code.
    code = str(getattr(error, "code", None))
    return int(code) if re.fullmatch(r"[45][0-9]{2}", code, re.ASCII) else None


def _model_error_code(error: Exception, status: int | None) -> str:
    if status == 429 or isinstance(error, ModelRateLimitError):
        return "model_rate_limited"
    if status in (401, 402, 403) or isinstance(error, (ModelAuthenticationError, ModelPermissionDeniedError)):
        return "model_access"
    if (status is not None and 400 <= status < 500) or isinstance(error, (ModelInvalidRequestError, ModelNotFoundError)):
        return "model_rejected"
    if ((status is not None and 500 <= status < 600)
            or isinstance(error, (ModelAPIError, ModelTimeoutError, ModelConnectionError,
                                  TimeoutError, ConnectionError, TimeoutException, NetworkError))):
        return "model_unavailable"
    return "agent_failed"


class _ModelFailures(AsyncCallbackHandler):
    def __init__(self):
        self.active = set()
        self.errors = []
        self.terminal: Exception | None = None

    async def on_chat_model_start(self, serialized, messages, *, run_id, metadata=None, **kwargs):
        metadata = metadata or {}
        namespace = metadata.get("langgraph_checkpoint_ns", "")
        # Nested graph namespaces identify subagents. The tools node can also invoke models.
        if isinstance(namespace, str) and "|" not in namespace and metadata.get("langgraph_node") != "tools":
            self.active.add(run_id)

    async def on_llm_end(self, response, *, run_id, **kwargs):
        self.active.discard(run_id)

    async def on_llm_error(self, error, *, run_id, **kwargs):
        if run_id in self.active:
            self.active.remove(run_id)
            self.errors.append(error)

    def report(self):
        error = self.terminal
        status = _http_status(error)
        # Only the exception that escaped the graph can determine the code.
        code = _model_error_code(error, status) if error is not None and any(error is seen for seen in self.errors) else "agent_failed"
        logger.warning("Agent run failed: %s%s (%s)", type(error).__name__ if error else "RunError",
                       f" (HTTP {status})" if status is not None else "", code)
        return code


class _PrivateRunLogs(logging.Filter):
    def filter(self, record):
        return not _AGENT_RUNNING.get()


# Upstream logs can include model exceptions, messages and arguments.
for _logger_name in ("ag_ui_langgraph.agent", "ag_ui_langgraph.utils"):
    logging.getLogger(_logger_name).addFilter(_PrivateRunLogs())


class _RequestAgent(LangGraphAgent):
    pending: frozenset[str] = frozenset()
    denied: frozenset[str] = frozenset()
    fresh_user = False

    async def _handle_stream_events(self, input):
        try:
            async with aclosing(super()._handle_stream_events(input)) as events:
                async for event in events:
                    yield event
        except Exception as error:
            self.model_failures.terminal = error
            raise

    def _build_command_from_agui_resume(self, entries, *, open_interrupts=None):
        # LangGraph routes this map directly to the tasks that issued the interrupts.
        return Command(resume={
            entry.interrupt_id: entry.payload if entry.status == "resolved" else {
                DEFAULT_RESUME_SENTINEL_CANCELLED: True, "interrupt_id": entry.interrupt_id,
            }
            for entry in entries
        })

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
        reconciled = reconcile_history(
            messages, state.get("messages", []), self.pending, self.denied, self.fresh_user,
        )
        result["messages"] = [RemoveMessage(id=REMOVE_ALL_MESSAGES), *reconciled]
        result["host_pending"] = []
        return result


class LangGraphAdapter:
    def __init__(
        self, *, name: str, graph: CompiledStateGraph, allowed_host_tools: Set[str] = frozenset(),
        storage: ConversationStorage | None = None, max_steps: int = 500,
    ):
        if max_steps < 1:
            raise ValueError("The step limit must be positive")
        if not graph.checkpointer:
            raise ValueError("The graph must be compiled with a checkpointer")
        if storage is not None and (graph.checkpointer is not storage.checkpointer or graph.store is not storage.store):
            raise ValueError("Compile the graph with the supplied storage's checkpointer and store")
        self.storage = storage if storage is not None else InMemoryStorage(
            checkpointer=graph.checkpointer, store=graph.store,
        )
        self.graph = graph
        self.max_steps = max_steps
        self.allowed_host_tools = frozenset(allowed_host_tools)
        self.agent = _RequestAgent(
            name=name, graph=graph, emit_raw_events=False, emit_interrupt_outcome=True,
            enable_legacy_on_interrupt_event=False, subagent_visibility="attributed",
        )

    def asgi_app(self, *, settings: AgentSettings, identity: dict[str, str], path: str = "/"):
        """Serve this adapter and advertise the same host tool names it can accept."""
        from ..http import create_app

        return create_app(self, settings=settings, identity=identity, path=path,
                          host_tools=sorted(self.allowed_host_tools))

    async def run(self, context: RunContext) -> AsyncGenerator[BaseEvent, None]:
        incoming = context.request
        config = {"configurable": {"thread_id": context.checkpoint_id}}
        saved = await self.graph.aget_state(config)
        agent = self.agent.clone()
        agent.model_failures = _ModelFailures()
        agent.config = {
            "configurable": {CONVERSATION_KEY: context.conversation_key or context.checkpoint_id},
            "callbacks": [agent.model_failures],
            # ag_ui_langgraph fills in 25, which overrides the graph's own limit. A tool round takes several steps.
            "recursion_limit": self.max_steps,
        }
        stored_users = {
            message.id for message in saved.values.get("messages", []) if isinstance(message, HumanMessage)
        }
        latest_user = next((message for message in reversed(incoming.messages)
                            if message.role == "user" and not message.subagent_run_id), None)
        agent.fresh_user = latest_user is not None and latest_user.id not in stored_users
        interrupts = agent._interrupts_to_agui(saved.interrupts)
        expected = {item.id: item for item in interrupts}
        answers = {entry.interrupt_id: entry for entry in incoming.resume or ()}
        agent.pending = frozenset(saved.values.get("host_pending", ()))

        if incoming.resume is not None:
            if not expected and answers:
                raise ResumeUnavailable()
            if not answers or len(answers) != len(incoming.resume) or expected.keys() != answers.keys():
                raise ValueError("Resume must answer every pending interrupt")
            if agent.pending:
                raise ValueError("Host tool continuation cannot resume a native interrupt")
            for key, answer in answers.items():
                if expected[key].reason == "tool_call" and answer.status == "resolved":
                    if not isinstance(answer.payload, dict) or type(answer.payload.get("approved")) is not bool:
                        raise ValueError("Tool approval requires a boolean decision")
        elif expected:
            if not agent.fresh_user:
                raise ValueError("Resume must answer every pending interrupt")
            agent.denied = frozenset(item.tool_call_id for item in interrupts if item.tool_call_id)
            # Clear suspended tasks without replaying their protected code.
            await self.graph.aupdate_state(config, None, as_node=END)

        props = incoming.forwarded_props if isinstance(incoming.forwarded_props, dict) else {}
        request = incoming.model_copy(update={
            "thread_id": context.checkpoint_id,
            "tools": [tool for tool in incoming.tools or () if tool.name in self.allowed_host_tools],
            "context": [entry for entry in incoming.context or () if entry.description not in LEGACY_DESCRIPTIONS],
            "state": {},
            "forwarded_props": {"a2uiAction": props["a2uiAction"]} if "a2uiAction" in props else {},
        })
        token = _AGENT_RUNNING.set(True)
        input_token = request_input.set(request)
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
                    if event.type == EventType.RUN_ERROR:
                        event.message = "Agent run failed"
                        event.code = agent.model_failures.report()
                    yield event
        finally:
            request_input.reset(input_token)
            _AGENT_RUNNING.reset(token)
