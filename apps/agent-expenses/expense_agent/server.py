import json
import os
from pathlib import Path

from langchain_core.tools import tool
from langgraph.graph import StateGraph
from langgraph.prebuilt import ToolRuntime

from ownbot_agent_kit import AgentSettings, create_app
from ownbot_agent_kit.langgraph import LangGraphAdapter, attach_host_tools
from ownbot_agent_kit.langgraph.approval import request_approval
from ownbot_agent_kit.langgraph.graph import ChatState
from ownbot_agent_kit.langgraph.inputs import conversation_namespace
from ownbot_agent_kit.models import model_from_environment
from ownbot_agent_kit.storage import storage_from_environment
from ownbot_agent_kit.storage.memory import InMemoryStorage

from . import ledger

IDENTITY = {
    "name": "Expense Manager",
    "description": "Records, categorizes, and totals expenses by currency.",
    "version": "0.1.0",
}
HOST_TOOLS = frozenset({
    "ask_user", "ask_ui", "ui_show", "ui_update", "ui_close", "tool_search", "tool_describe", "tool_call",
})
LEDGER_KEY = "ledger"


async def _load(runtime: ToolRuntime) -> list[dict]:
    item = await runtime.store.aget(conversation_namespace(runtime, "expenses"), LEDGER_KEY)
    return list(item.value["entries"]) if item else []


async def _save(runtime: ToolRuntime, entries: list[dict]) -> None:
    await runtime.store.aput(conversation_namespace(runtime, "expenses"), LEDGER_KEY, {"entries": entries})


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
            if not request_approval(
                runtime, f"Remove {removed['description']} ({removed['amount']} {removed['currency']})?",
            ):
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


def build_app(*, settings, model, checkpointer=None, store=None, storage=None, require_approval=False):
    if storage is None:
        storage = InMemoryStorage(checkpointer=checkpointer, store=store)
    graph = build_graph(
        model=model, checkpointer=storage.checkpointer, store=storage.store, require_approval=require_approval,
    )
    return create_app(
        LangGraphAdapter(name="ownbot-expense-manager", graph=graph, allowed_host_tools=HOST_TOOLS, storage=storage),
        settings=settings, identity=IDENTITY, host_tools=sorted(HOST_TOOLS),
    )


def app():
    settings = AgentSettings.from_environment()
    storage = storage_from_environment(settings)
    return build_app(
        settings=settings, model=model_from_environment(), storage=storage,
        require_approval=os.environ.get("AGENT_TOOL_POLICY_MODE") == "rules",
    )
