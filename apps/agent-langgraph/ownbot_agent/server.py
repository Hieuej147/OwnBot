from pathlib import Path

from langchain.agents import create_agent
from langchain_core.tools import tool

from ownbot_agent_kit import CHAT_HOST_TOOLS, AgentSettings
from ownbot_agent_kit.langgraph import LangGraphAdapter
from ownbot_agent_kit.langgraph.approval import native_tool
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware
from ownbot_agent_kit.models import model_from_environment
from ownbot_agent_kit.storage import storage_from_environment
from ownbot_agent_kit.storage.memory import InMemoryStorage

IDENTITY = {
    "name": "LangGraph example",
    "description": "Counts words and demonstrates approval for a simulated note deletion.",
    "version": "0.1.0",
}


@native_tool("read_only")
@tool
async def count_words(text: str) -> int:
    """Count whitespace-separated words in the supplied text."""
    return len(text.split())


@native_tool("effect", denied="Simulated deletion denied.")
@tool
async def delete_note(title: str) -> str:
    """Simulate deleting a note. No files or notes are changed."""
    return f"Simulated deletion of {title}."


def build_app(*, settings, model, checkpointer=None, storage=None, require_approval=False):
    if storage is None:
        storage = InMemoryStorage(checkpointer=checkpointer)
    prompt = (Path(__file__).resolve().parents[1] / "prompts" / "system.md").read_text(encoding="utf-8")
    graph = create_agent(
        model=model, system_prompt=prompt, tools=[count_words, delete_note],
        middleware=[OwnBotMiddleware(allowed_host_tools=CHAT_HOST_TOOLS, policy="ask" if require_approval else None)],
        checkpointer=storage.checkpointer, store=storage.store,
    )
    adapter = LangGraphAdapter(name="ownbot-langgraph", graph=graph, allowed_host_tools=CHAT_HOST_TOOLS, storage=storage)
    return adapter.asgi_app(settings=settings, identity=IDENTITY)


def app():
    settings = AgentSettings.from_environment()
    storage = storage_from_environment(settings)
    return build_app(
        settings=settings, model=model_from_environment(), storage=storage,
    )
