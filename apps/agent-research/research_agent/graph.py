from pathlib import Path

from deepagents.backends.state import StateBackend
from deepagents.middleware.subagents import SubAgentMiddleware
from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, TodoListMiddleware
from langchain_core.messages import ToolMessage
from langgraph.errors import GraphBubbleUp
from langgraph.types import Command
from langsmith import tracing_context
from ownbot_agent_kit import CHAT_HOST_TOOLS
from ownbot_agent_kit.langgraph.approval import native_tool
from ownbot_agent_kit.langgraph.inputs import answer_unknown_tool
from ownbot_agent_kit.langgraph.middleware import OwnBotMiddleware

from .budget import RunBudget
from .config import ResearchError
from .sources import UNCHECKED_REPORT
from .team import TeamBuilder, research_roles
from .tools import ResearchToolkit, result, validated_arguments


class ToolErrors(AgentMiddleware):
    """Keep provider, parser, and storage exceptions out of tool results."""

    def __init__(self, native_names, specialist_names):
        self._native_names = native_names
        self._specialist_names = specialist_names

    @staticmethod
    def failure(request, message):
        if (request.tool_call["name"] == "task"
                and request.tool_call["args"].get("subagent_type") == "fact_checker"):
            message = f"{message} {UNCHECKED_REPORT}"
        return ToolMessage(
            content=result({"error": message}), name=request.tool_call["name"],
            tool_call_id=request.tool_call["id"], status="error",
        )

    async def awrap_tool_call(self, request, handler):
        try:
            if request.tool is not None and request.tool.name in self._native_names:
                args = request.tool_call["args"]
                validated = validated_arguments(request.tool, args)
                if validated is not args:
                    request = request.override(tool_call={**request.tool_call, "args": validated})
            response = await handler(request)
        except GraphBubbleUp:
            raise
        except ResearchError as error:
            return self.failure(request, str(error))
        except Exception:
            message = "The specialist could not complete its task." if request.tool_call["name"] == "task" else "The tool could not complete its work."
            return self.failure(request, message)
        if isinstance(response, ToolMessage) and response.status == "error":
            if request.tool is None and request.tool_call["name"] in self._specialist_names:
                return response
            return self.failure(request, "The tool rejected its arguments or is unavailable.")
        return response


class ResearchHostTools(OwnBotMiddleware):
    def __init__(self, specialists):
        super().__init__(allowed_host_tools=CHAT_HOST_TOOLS)
        self._specialists = specialists

    async def awrap_tool_call(self, request, handler):
        name = request.tool_call["name"]
        if (request.tool is None and name in self._specialists
                and request.tool_call["id"] not in request.state.get("host_pending", ())):
            message = f'Call task with subagent_type set to "{name}" and provide a description.'
            if name == "fact_checker":
                message = f"{message} {UNCHECKED_REPORT}"
            return await answer_unknown_tool(request, handler, message=message)
        return await super().awrap_tool_call(request, handler)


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
            response = await handler(request)
        if role == "fact_checker":
            # Deep Agents returns a Command after an isolated task completes. Its refusal paths
            # return plain text, and an interrupted task has not returned yet.
            messages = response.update.get("messages", ()) if isinstance(response, Command) and isinstance(response.update, dict) else ()
            if any(isinstance(message, ToolMessage) and message.status == "success" and message.text.strip()
                   for message in messages):
                await self._budget.mark_fact_checked(request.runtime)
            elif not isinstance(response, ToolMessage) or response.status != "error":
                raise ResearchError("The specialist did not complete its check.")
        return response


def build_graph(*, model, subagent_model, toolkit: ResearchToolkit, checkpointer, store):
    prompts = Path(__file__).resolve().parent / "prompts"
    tools = toolkit.build()
    roles = research_roles()
    errors = ToolErrors(tools.keys(), frozenset(role.name for role in roles))
    specs = TeamBuilder(tools, subagent_model if subagent_model is not None else model, prompts, errors).build(
        roles,
    )
    delegation = SubAgentMiddleware(
        backend=StateBackend(), subagents=specs, private_state_keys=frozenset({"host_pending", "ag-ui"}),
    )
    planning = TodoListMiddleware()
    for middleware in (planning, delegation):
        for item in middleware.tools:
            if item.name in {"write_todos", "task"}:
                native_tool("effect", approval="allow")(item)
    # The host wrapper runs before the native policy. It owns pending host calls
    # and ends the model loop after native siblings have returned.
    with tracing_context(enabled=False, parent=False):
        return create_agent(
            name="research_lead", model=model, system_prompt=(prompts / "lead.md").read_text(encoding="utf-8"),
            tools=[tools[name] for name in (
                "web_search", "list_sources", "save_report", "read_report", "request_more_budget",
            )],
            middleware=[
                errors, ResearchHostTools(delegation.subagent_names),
                LeadToolPolicy(toolkit.budget, delegation.subagent_names), planning, delegation,
            ],
            checkpointer=checkpointer, store=store,
        )
