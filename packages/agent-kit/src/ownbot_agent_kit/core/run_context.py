from collections.abc import AsyncGenerator
from dataclasses import dataclass
from typing import Literal, Protocol

from ag_ui.core.events import BaseEvent
from ag_ui.core.types import RunAgentInput

from .settings import WireProfile

Purpose = Literal["chat", "control"]


@dataclass(frozen=True)
class RunContext:
    request: RunAgentInput
    checkpoint_id: str
    profile: WireProfile
    conversation_id: str | None = None
    conversation_key: str | None = None
    purpose: Purpose = "chat"


class RunAgent(Protocol):
    def run(self, context: RunContext) -> AsyncGenerator[BaseEvent, None]: ...


class ResumeUnavailable(ValueError):
    pass
