from collections.abc import AsyncGenerator, Mapping
from dataclasses import dataclass
from enum import Enum
import hashlib
import hmac
import os
from typing import Protocol

from ag_ui.core.events import BaseEvent
from ag_ui.core.types import RunAgentInput
from pydantic import BaseModel, ConfigDict, Field, SecretStr


class WireProfile(str, Enum):
    OWNBOT = "ownbot-0.0.59"
    AG_UI_1_0 = "1.0"


class AgentSettings(BaseModel):
    model_config = ConfigDict(frozen=True, hide_input_in_errors=True)

    token: SecretStr = Field(min_length=32)
    namespace: str = Field(default="ownbot", min_length=1, max_length=128)
    profile: WireProfile = WireProfile.OWNBOT
    max_request_bytes: int = Field(default=16 * 1024 * 1024, gt=0)

    @classmethod
    def from_environment(cls, environment: Mapping[str, str] | None = None):
        env = os.environ if environment is None else environment
        return cls(
            token=env.get("AGENT_TOKEN", ""),
            namespace=env.get("AGENT_NAMESPACE", "ownbot"),
            profile=env.get("AGENT_WIRE_PROFILE", WireProfile.OWNBOT),
            max_request_bytes=env.get("AGENT_MAX_REQUEST_BYTES", str(16 * 1024 * 1024)),
        )

    def authenticate(self, header: str) -> bool:
        scheme, _, credential = header.partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(
            credential.encode(), self.token.get_secret_value().encode()
        )

    def checkpoint_id(self, thread_id: str) -> str:
        namespace = self.namespace.encode()
        return hmac.new(
            self.token.get_secret_value().encode(),
            len(namespace).to_bytes(2, "big") + namespace + thread_id.encode(),
            hashlib.sha256,
        ).hexdigest()


@dataclass(frozen=True)
class RunContext:
    request: RunAgentInput
    checkpoint_id: str
    profile: WireProfile


class RunAgent(Protocol):
    def run(self, context: RunContext) -> AsyncGenerator[BaseEvent, None]: ...
