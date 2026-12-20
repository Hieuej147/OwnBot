import re

from ag_ui.core.types import RunAgentInput
from pydantic import field_validator

from .run_context import Purpose
from .settings import WireProfile

IDENTIFIER = re.compile(r"[^\x00-\x1f\x7f-\x9f\ud800-\udfff]{1,256}")


class _Request(RunAgentInput):
    @field_validator("context", mode="before")
    @classmethod
    def ignore_malformed_context(cls, entries):
        if not isinstance(entries, list):
            return None
        return [
            entry for entry in entries if isinstance(entry, dict)
            and isinstance(entry.get("description"), str) and isinstance(entry.get("value"), str)
        ]


def conversation_identity(request: RunAgentInput) -> tuple[str, Purpose]:
    props = request.forwarded_props
    ownbot = props.get("ownbot") if isinstance(props, dict) else None
    if ownbot is None and (not isinstance(props, dict) or "ownbot" not in props):
        return request.thread_id, "chat"
    if isinstance(ownbot, dict):
        identifier, purpose = ownbot.get("conversationId"), ownbot.get("purpose")
        if isinstance(identifier, str) and IDENTIFIER.fullmatch(identifier) and purpose in ("chat", "control"):
            return identifier, purpose
    raise ValueError("Invalid OwnBot conversation identity")


def read_request(body: bytes, profile: WireProfile) -> RunAgentInput:
    request = _Request.model_validate_json(body, strict=True, by_name=False, extra="ignore")
    if not all(IDENTIFIER.fullmatch(value) for value in (request.run_id, request.thread_id)):
        raise ValueError("Invalid run identifiers")
    if profile == WireProfile.AG_UI_1_0 and request.protocol_version is not None:
        if not re.fullmatch(r"1\.(0|[1-9]\d*)", request.protocol_version):
            raise ValueError("Unsupported protocol version")
    message_ids = [message.id for message in request.messages]
    tool_names = [tool.name for tool in request.tools or ()]
    resume_ids = [entry.interrupt_id for entry in request.resume or ()]
    for identifiers in (message_ids, tool_names, resume_ids):
        if len(identifiers) != len(set(identifiers)) or not all(
            IDENTIFIER.fullmatch(value) for value in identifiers
        ):
            raise ValueError("Invalid or duplicate entity identifiers")
    return request
