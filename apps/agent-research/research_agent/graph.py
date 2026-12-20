from pathlib import Path

from deepagents.backends.state import StateBackend
from deepagents.middleware.subagents import SubAgentMiddleware
from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, TodoListMiddleware
from langchain_core.messages import ToolMessage
from langgraph.errors import GraphBubbleUp
from langsmith import tracing_context
from ownbot_agent_kit import CHAT_HOST_TOOLS
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware

from .budget import RunBudget
from .config import ResearchError
from .team import TeamBuilder, research_roles
from .tools import ResearchToolkit, result


class ToolErrors(AgentMiddleware):
    """Keep provider, parser, and storage exceptions out of tool results."""

    @staticmethod
    def failure(request, message):
        return ToolMessage(
            content=result({"error": message}), name=request.tool_call["name"],
            tool_call_id=request.tool_call["id"], status="error",
        )

    async def awrap_tool_call(self, request, handler):
        try:
            response = await handler(request)
        except GraphBubbleUp:
            raise
        except ResearchError as error:
            return self.failure(request, str(error))
        except Exception:
            message = "The specialist could not complete its task." if request.tool_call["name"] == "task" else "The tool could not complete its work."
            return self.failure(request, message)
        if isinstance(response, ToolMessage) and response.status == "error":
            return self.failure(request, "The tool rejected its arguments or is unavailable.")
        return response


class LeadToolPolicy(AgentMiddleware):
    def __init__(self, budget: RunBudget, specialists: frozenset[str]):
        self._budget = budget
        self._specialists = specialists

    async def awrap_tool_call(self, request, handler):
        name = request.tool_call["name"]
        if name == "request_more_budget" and len(request.state["messages"][-1].tool_calls) != 1:
            raise ResearchError("Call request_more_budget by itself.")
        if name != "task":
            return await handler(request)
        args = request.tool_call["args"]
        role = args.get("subagent_type")
        description = args.get("description")
        if (not isinstance(role, str) or role not in self._specialists or not isinstance(description, str)
                or not description.strip() or len(description) > 12_000):
            raise ResearchError("Choose an available specialist and give it a task of up to 12,000 characters.")
        await self._budget.spend(request.runtime, "tasks")
        async with self._budget.task_slot(request.runtime):
            return await handler(request)


def build_graph(*, model, subagent_model, toolkit: ResearchToolkit, checkpointer, store):
    prompts = Path(__file__).resolve().parent / "prompts"
    tools = toolkit.build()
    errors = ToolErrors()
    specs = TeamBuilder(tools, subagent_model if subagent_model is not None else model, prompts, errors).build(
        research_roles(),
    )
    delegation = SubAgentMiddleware(
        backend=StateBackend(), subagents=specs, private_state_keys=frozenset({"host_pending", "ag-ui"}),
    )
    # The host wrapper runs before the native policy. It owns pending host calls
    # and ends the model loop after native siblings have returned.
    with tracing_context(enabled=False, parent=False):
        return create_agent(
            name="research_lead", model=model, system_prompt=(prompts / "lead.md").read_text(encoding="utf-8"),
            tools=[tools[name] for name in (
                "web_search", "list_sources", "save_report", "read_report", "request_more_budget",
            )],
            middleware=[
                OwnBotMiddleware(allowed_host_tools=CHAT_HOST_TOOLS), errors,
                LeadToolPolicy(toolkit.budget, delegation.subagent_names), TodoListMiddleware(), delegation,
            ],
            checkpointer=checkpointer, store=store,
        )
