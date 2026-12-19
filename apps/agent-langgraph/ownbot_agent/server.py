import os
from pathlib import Path

from langchain.agents import create_agent
from langchain_core.tools import tool
from langgraph.prebuilt import ToolRuntime

from ownbot_agent_kit import AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter
from ownbot_agent_kit.langgraph.approval import request_approval
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware
from ownbot_agent_kit.models import model_from_environment
from ownbot_agent_kit.storage import storage_from_environment
from ownbot_agent_kit.storage.memory import InMemoryStorage

IDENTITY = {
    "name": "LangGraph example",
    "description": "Counts words and demonstrates approval for a simulated note deletion.",
    "version": "0.1.0",
}
HOST_TOOLS = frozenset({"ui_show", "ui_update", "ui_close", "tool_search", "tool_describe", "tool_call"})


@tool
async def count_words(text: str) -> int:
    """Count whitespace-separated words in the supplied text."""
    return len(text.split())


def delete_note_tool(require_approval: bool):
    @tool
    async def delete_note(title: str, runtime: ToolRuntime) -> str:
        """Simulate deleting a note. No files or notes are changed."""
        if require_approval and not request_approval(runtime, "Approve the simulated deletion?"):
            return "Simulated deletion denied."
        return f"Simulated deletion of {title}."

    return delete_note


def build_app(*, settings, model, checkpointer=None, storage=None, require_approval=False):
    if storage is None:
        storage = InMemoryStorage(checkpointer=checkpointer)
    prompt = (Path(__file__).resolve().parents[1] / "prompts" / "system.md").read_text(encoding="utf-8")
    graph = create_agent(
        model=model, system_prompt=prompt, tools=[count_words, delete_note_tool(require_approval)],
        middleware=[OwnBotMiddleware(allowed_host_tools=HOST_TOOLS)],
        checkpointer=storage.checkpointer, store=storage.store,
    )
    return create_app(
        LangGraphAdapter(name="ownbot-langgraph", graph=graph, allowed_host_tools=HOST_TOOLS, storage=storage),
        settings=settings, identity=IDENTITY, host_tools=sorted(HOST_TOOLS),
    )


def app():
    settings = AgentSettings.from_environment()
    storage = storage_from_environment(settings)
    return build_app(
        settings=settings, model=model_from_environment(), storage=storage,
        require_approval=os.environ.get("AGENT_TOOL_POLICY_MODE") == "rules",
    )
