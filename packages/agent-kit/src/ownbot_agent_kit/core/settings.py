from collections.abc import Mapping
from enum import Enum
import hmac
import os

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from .keys import scoped_key


class WireProfile(str, Enum):
    OWNBOT = "ownbot-0.0.59"
    AG_UI_1_0 = "1.0"


class AgentSettings(BaseModel):
    model_config = ConfigDict(frozen=True, hide_input_in_errors=True)

    token: SecretStr = Field(min_length=32)
    storage_key: SecretStr | None = Field(default=None, min_length=32)
    namespace: str = Field(default="ownbot", min_length=1, max_length=128)
    profile: WireProfile = WireProfile.OWNBOT
    max_request_bytes: int = Field(default=16 * 1024 * 1024, gt=0)

    @classmethod
    def from_environment(cls, environment: Mapping[str, str] | None = None):
        env = os.environ if environment is None else environment
        return cls(
            token=env.get("AGENT_TOKEN", ""),
            storage_key=env.get("AGENT_STORAGE_KEY"),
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
        secret = self.storage_key if self.storage_key is not None else self.token
        return scoped_key(secret.get_secret_value(), self.namespace, thread_id)
