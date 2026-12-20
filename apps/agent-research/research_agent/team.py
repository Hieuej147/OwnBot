from dataclasses import dataclass
from pathlib import Path

from deepagents.middleware.subagents import SubAgent
from langchain.agents.middleware import AgentMiddleware
from langchain_core.language_models import BaseChatModel
from langchain_core.tools import BaseTool

from .config import ResearchError


@dataclass(frozen=True, slots=True)
class SubagentRole:
    name: str
    description: str
    prompt_file: str
    tools: tuple[str, ...]
    model: BaseChatModel | None = None


class FactCheckRefusal(AgentMiddleware):
    async def aafter_model(self, state, runtime):
        response = state["messages"][-1]
        if (response.text.strip() == "CHECK_NOT_COMPLETED"
                or response.additional_kwargs.get("refusal")
                or any(block.get("type") == "refusal" for block in response.content_blocks)
                or response.response_metadata.get("finish_reason") == "content_filter"):
            raise ResearchError("The specialist did not complete its check.")


class TeamBuilder:
    def __init__(
        self, tools: dict[str, BaseTool], model: BaseChatModel, prompts: Path, errors: AgentMiddleware,
    ):
        self._tools = tools
        self._model = model
        self._prompts = prompts
        self._errors = errors

    def build(self, roles: tuple[SubagentRole, ...]) -> list[SubAgent]:
        shared = (self._prompts / "specialist.md").read_text(encoding="utf-8")
        return [
            SubAgent(
                name=role.name, description=role.description, mode="isolated",
                system_prompt=shared + "\n\n" + (self._prompts / role.prompt_file).read_text(encoding="utf-8"),
                model=role.model if role.model is not None else self._model,
                tools=[self._tools[name] for name in role.tools],
                middleware=[self._errors, FactCheckRefusal()] if role.name == "fact_checker" else [self._errors],
            )
            for role in roles
        ]


def research_roles() -> tuple[SubagentRole, ...]:
    return (
        SubagentRole("web_researcher", "Find and compare evidence on one research question.", "web_researcher.md",
                     ("web_search", "news_search", "read_page", "note_source")),
        SubagentRole("document_reader", "Read one long page or PDF and identify pertinent passages.", "document_reader.md",
                     ("read_page", "read_pdf", "note_source")),
        SubagentRole("fact_checker", "Check specific claims against independent evidence.", "fact_checker.md",
                     ("web_search", "read_page", "list_sources")),
        SubagentRole("data_analyst", "Calculate and compare quantities with explicitly stated assumptions.", "data_analyst.md",
                     ("calculate", "summarize_numbers", "list_sources")),
        SubagentRole("critic", "Review a saved draft for evidence gaps and contradictions.", "critic.md",
                     ("list_sources", "read_report")),
    )
