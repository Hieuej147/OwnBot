import os
from pathlib import Path

from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.prebuilt import ToolRuntime
from langgraph.types import interrupt
from pydantic import SecretStr

from ownbot_agent_kit.langgraph.openai_compat import OpenAICompatibleChat
from ownbot_agent_kit import AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter, create_chat_graph

HOST_TOOLS = frozenset({"ui_show", "ui_update", "ui_close", "tool_search", "tool_describe", "tool_call"})


@tool
async def count_words(text: str) -> int:
    """Count whitespace-separated words in the supplied text."""
    return len(text.split())


def delete_note_tool(require_approval: bool):
    @tool
    async def delete_note(title: str, runtime: ToolRuntime) -> str:
        """Simulate deleting a note. No files or notes are changed."""
        if require_approval:
            decision = interrupt({
                "reason": "tool_call", "toolCallId": runtime.tool_call_id,
                "message": "Approve the simulated deletion?",
                "responseSchema": {
                    "type": "object", "properties": {"approved": {"type": "boolean"}},
                    "required": ["approved"],
                },
            })
            if not isinstance(decision, dict) or decision.get("approved") is not True:
                return "Simulated deletion denied."
        return f"Simulated deletion of {title}."

    return delete_note


def build_app(*, settings, model, checkpointer, require_approval=False):
    prompt = (Path(__file__).resolve().parents[1] / "prompts" / "system.md").read_text(encoding="utf-8")
    graph = create_chat_graph(
        model=model, prompt=prompt, checkpointer=checkpointer,
        native_tools=[count_words, delete_note_tool(require_approval)], allowed=HOST_TOOLS,
    )
    return create_app(
        LangGraphAdapter(name="ownbot-langgraph", graph=graph, allowed_host_tools=HOST_TOOLS),
        settings=settings,
    )


def app():
    # Set provider tracing before constructing the model or starting a graph.
    os.environ["LANGSMITH_TRACING"] = "false"
    os.environ["LANGCHAIN_TRACING_V2"] = "false"
    settings = AgentSettings.from_environment()
    model = OpenAICompatibleChat(
        model=os.environ["AGENT_LLM_MODEL"],
        base_url=os.environ["AGENT_LLM_BASE_URL"],
        api_key=SecretStr(os.environ["AGENT_LLM_API_KEY"]),
        use_responses_api=False,
        timeout=float(os.environ.get("AGENT_LLM_TIMEOUT_SECONDS", "60")),
        max_retries=0,
    )
    return build_app(
        settings=settings, model=model, checkpointer=InMemorySaver(),
        require_approval=os.environ.get("AGENT_TOOL_POLICY_MODE") == "rules",
    )
