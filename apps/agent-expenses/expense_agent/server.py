import json
import os
from pathlib import Path

from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import StateGraph
from langgraph.prebuilt import ToolRuntime
from langgraph.store.memory import InMemoryStore
from langgraph.types import interrupt
from pydantic import SecretStr

from ownbot_agent_kit.langgraph.openai_compat import OpenAICompatibleChat
from ownbot_agent_kit import AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter, attach_host_tools
from ownbot_agent_kit.langgraph.graph import ChatState

from . import ledger

# OwnBot's tools this bot may call: questions, A2UI surfaces and the tool catalog. Each call goes
# back to OwnBot, which runs it under the host's policy and returns the result in a new POST.
HOST_TOOLS = frozenset({
    "ask_user", "ask_ui", "ui_show", "ui_update", "ui_close", "tool_search", "tool_describe", "tool_call",
})
LEDGER_KEY = "ledger"


def _namespace(runtime: ToolRuntime) -> tuple[str, str]:
    thread_id = (runtime.config.get("configurable") or {}).get("thread_id")
    if not thread_id:
        raise ledger.LedgerError("This conversation has no thread id.")
    return ("expenses", str(thread_id))


async def _load(runtime: ToolRuntime) -> list[dict]:
    item = await runtime.store.aget(_namespace(runtime), LEDGER_KEY)
    return list(item.value["entries"]) if item else []


async def _save(runtime: ToolRuntime, entries: list[dict]) -> None:
    await runtime.store.aput(_namespace(runtime), LEDGER_KEY, {"entries": entries})


def _result(value: object) -> str:
    return json.dumps(value, ensure_ascii=False)


@tool
async def record_expenses(items: list[ledger.ExpenseItem], runtime: ToolRuntime) -> str:
    """Record one or more expenses in this conversation's ledger. Leave category empty when unclear."""
    try:
        entries, added = ledger.add(await _load(runtime), items)
    except ledger.LedgerError as error:
        return _result({"error": str(error)})
    await _save(runtime, entries)
    return _result({"added": added, "uncategorized": [entry["id"] for entry in added if entry["category"] is None]})


@tool
async def set_expense_category(expense_id: str, category: ledger.Category, runtime: ToolRuntime) -> str:
    """Set the category of a recorded expense, by its id (e1, e2, ...)."""
    try:
        entries = ledger.set_category(await _load(runtime), expense_id, category)
    except ledger.LedgerError as error:
        return _result({"error": str(error)})
    await _save(runtime, entries)
    return _result({"updated": expense_id, "category": category})


@tool
async def summarize_expenses(runtime: ToolRuntime) -> str:
    """Totals of this conversation's ledger per currency and category, and the expenses still uncategorized."""
    entries = await _load(runtime)
    return _result({**ledger.summarize(entries), "entries": entries})


def remove_expense_tool(require_approval: bool):
    @tool
    async def remove_expense(expense_id: str, runtime: ToolRuntime) -> str:
        """Remove a recorded expense from the ledger, by its id."""
        entries = await _load(runtime)
        try:
            remaining, removed = ledger.remove(entries, expense_id)
        except ledger.LedgerError as error:
            return _result({"error": str(error)})
        if require_approval:
            decision = interrupt({
                "reason": "tool_call", "toolCallId": runtime.tool_call_id,
                "message": f"Remove {removed['description']} ({removed['amount']} {removed['currency']})?",
                "responseSchema": {
                    "type": "object", "properties": {"approved": {"type": "boolean"}}, "required": ["approved"],
                },
            })
            if not isinstance(decision, dict) or decision.get("approved") is not True:
                return _result({"error": "The person declined the removal. Nothing was removed."})
            remaining, removed = ledger.remove(await _load(runtime), expense_id)
        await _save(runtime, remaining)
        return _result({"removed": removed})

    return remove_expense


def build_graph(*, model, checkpointer, store, require_approval=False):
    prompt = (Path(__file__).resolve().parents[1] / "prompts" / "system.md").read_text(encoding="utf-8")
    builder = StateGraph(ChatState)
    attach_host_tools(
        builder, model=model, prompt=prompt, allowed=HOST_TOOLS,
        native_tools=[record_expenses, set_expense_category, summarize_expenses, remove_expense_tool(require_approval)],
    )
    return builder.compile(checkpointer=checkpointer, store=store)


def build_app(*, settings, model, checkpointer, store, require_approval=False):
    graph = build_graph(model=model, checkpointer=checkpointer, store=store, require_approval=require_approval)
    return create_app(
        LangGraphAdapter(name="ownbot-expense-manager", graph=graph, allowed_host_tools=HOST_TOOLS),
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
        settings=settings, model=model, checkpointer=InMemorySaver(), store=InMemoryStore(),
        require_approval=os.environ.get("AGENT_TOOL_POLICY_MODE") == "rules",
    )
