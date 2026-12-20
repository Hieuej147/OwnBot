from contextlib import aclosing
import logging
import os

from ag_ui.core.events import (
    EventType, ReasoningEndEvent, ReasoningMessageEndEvent, TextMessageEndEvent, ToolCallEndEvent,
)
from langsmith import tracing_context
from ownbot_agent_kit import CHAT_HOST_TOOLS, AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter
from ownbot_agent_kit.models import OpenAICompatibleChat, model_from_environment
from ownbot_agent_kit.storage import storage_from_environment
from ownbot_agent_kit.storage.memory import InMemoryStorage

from .budget import RunBudget
from .config import ResearchSettings
from .fetch import PageFetcher
from .fetch.extract import DocumentExtractor
from .graph import build_graph
from .search.searxng import SearxngSearchProvider
from .sources import SourceRegistry
from .tools import ResearchToolkit


def disable_tracing():
    for prefix in ("LANGSMITH", "LANGCHAIN"):
        for suffix in ("TRACING", "TRACING_V2"):
            os.environ[f"{prefix}_{suffix}"] = "false"


class ResearchAdapter(LangGraphAdapter):
    async def run(self, context):
        # Override even an inherited tracing context or a cached environment value.
        # A failed provider stream may leave an open message when the Kit receives
        # SUBAGENT_ERROR. Close the child's frames before forwarding its terminal.
        starts = {
            EventType.TEXT_MESSAGE_START: TextMessageEndEvent,
            EventType.TOOL_CALL_START: ToolCallEndEvent,
            EventType.REASONING_START: ReasoningEndEvent,
            EventType.REASONING_MESSAGE_START: ReasoningMessageEndEvent,
        }
        ends = {closer.model_fields["type"].default for closer in starts.values()}
        frames = {}
        closed = set()
        with tracing_context(enabled=False, parent=False):
            async with aclosing(super().run(context)) as events:
                async for event in events:
                    owner = getattr(event, "subagent_run_id", None)
                    if owner in closed:
                        continue
                    if owner and event.type in starts:
                        field = "tool_call_id" if event.type == EventType.TOOL_CALL_START else "message_id"
                        closer = starts[event.type](subagent_run_id=owner, **{field: getattr(event, field)})
                        frames.setdefault(owner, {})[(closer.type, getattr(event, field))] = closer
                    elif owner and event.type in ends:
                        identifier = getattr(event, "tool_call_id", None) or getattr(event, "message_id", None)
                        frames.get(owner, {}).pop((event.type, identifier), None)
                    elif event.type == EventType.SUBAGENT_ERROR:
                        for closer in reversed(tuple(frames.pop(owner, {}).values())):
                            yield closer
                        closed.add(owner)
                    elif event.type == EventType.SUBAGENT_FINISHED:
                        frames.pop(owner, None)
                        closed.add(owner)
                    yield event


def build_app(
    *, settings, model, research=None, subagent_model=None, storage=None,
    search=None, fetcher=None, extractor=None,
):
    disable_tracing()
    for name in ("httpx", "httpcore", "pypdf", "trafilatura"):
        logging.getLogger(name).setLevel(logging.CRITICAL)
    if research is None:
        research = ResearchSettings()
    if storage is None:
        storage = InMemoryStorage()
    toolkit = ResearchToolkit(
        search=search if search is not None else SearxngSearchProvider(research.searxng_url, research.searxng_token),
        fetcher=fetcher if fetcher is not None else PageFetcher(research),
        extractor=extractor if extractor is not None else DocumentExtractor(research),
        sources=SourceRegistry(), budget=RunBudget(research),
    )
    graph = build_graph(
        model=model, subagent_model=subagent_model, toolkit=toolkit,
        checkpointer=storage.checkpointer, store=storage.store,
    )
    return create_app(
        ResearchAdapter(name="research-lead", graph=graph, allowed_host_tools=CHAT_HOST_TOOLS, storage=storage),
        settings=settings,
        identity={"name": "Research Lead", "description": "Plans, checks, and cites research.", "version": "0.1.0"},
        host_tools=sorted(CHAT_HOST_TOOLS),
    )


def app():
    disable_tracing()
    settings = AgentSettings.from_environment()
    research = ResearchSettings.from_environment(os.environ)
    with tracing_context(enabled=False, parent=False):
        model = model_from_environment()
        subagent_model = None
        if research.subagent_model:
            subagent_model = OpenAICompatibleChat(
                model=research.subagent_model, base_url=model.openai_api_base, api_key=model.openai_api_key,
                timeout=model.request_timeout, max_retries=model.max_retries, use_responses_api=False,
            )
        return build_app(
            settings=settings, research=research, model=model, subagent_model=subagent_model,
            storage=storage_from_environment(settings),
        )
