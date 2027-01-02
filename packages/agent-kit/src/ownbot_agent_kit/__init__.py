from .core import AgentSettings, RunAgent, RunContext, WireProfile
from .host_tools import (
    BOT_HOST_TOOLS,
    CATALOG_HOST_TOOLS,
    CHAT_HOST_TOOLS,
    GROUP_HOST_TOOLS,
    HISTORY_HOST_TOOLS,
    MEMORY_HOST_TOOLS,
    QUESTION_HOST_TOOLS,
    RESULT_HOST_TOOLS,
    ROUTINE_HOST_TOOLS,
    SKILL_HOST_TOOLS,
    VISUAL_HOST_TOOLS,
)

__all__ = [
    "BOT_HOST_TOOLS", "CATALOG_HOST_TOOLS", "CHAT_HOST_TOOLS", "GROUP_HOST_TOOLS", "HISTORY_HOST_TOOLS",
    "MEMORY_HOST_TOOLS", "QUESTION_HOST_TOOLS", "RESULT_HOST_TOOLS", "ROUTINE_HOST_TOOLS", "SKILL_HOST_TOOLS", "VISUAL_HOST_TOOLS",
    "AgentSettings", "RunAgent", "RunContext", "WireProfile", "create_app",
]


def __getattr__(name: str):
    if name == "create_app":
        from .http import create_app

        return create_app
    raise AttributeError(name)
