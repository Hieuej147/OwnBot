from collections.abc import AsyncGenerator
from contextlib import aclosing
import logging
import re

from ag_ui.core.events import BaseEvent, Event, RunErrorEvent
from ag_ui.core.types import RunAgentInput
from ag_ui.encoder import EventEncoder
from pydantic import TypeAdapter

from . import RunAgent, RunContext, WireProfile

logger = logging.getLogger(__name__)
EVENT = TypeAdapter(Event)
MAX_EVENT_BYTES = 1024 * 1024
MAX_RUN_BYTES = 16 * 1024 * 1024
IDENTIFIER = re.compile(r"[^\x00-\x1f\x7f-\x9f\ud800-\udfff]{1,256}")


def read_request(body: bytes, profile: WireProfile) -> RunAgentInput:
    request = RunAgentInput.model_validate_json(body, strict=True, by_name=False, extra="ignore")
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


class EventOrder:
    def __init__(self, context: RunContext):
        self.context = context
        self.started = False
        self.open: dict[tuple, str | None] = {}
        self.seen: set[tuple] = set()

    def check(self, event: BaseEvent) -> None:
        event_type = event.type.value
        owner = getattr(event, "subagent_run_id", None)
        if event_type == "RUN_ERROR":
            return
        if event_type in {"RUN_STARTED", "RUN_FINISHED"}:
            if (event.thread_id, event.run_id) != (
                self.context.request.thread_id, self.context.request.run_id
            ):
                raise ValueError("Run identifiers do not match the request")
        if event_type == "RUN_STARTED" and not self.started:
            self.started = True
            return
        if not self.started or event_type == "RUN_STARTED":
            raise ValueError("Invalid run start")
        if event_type == "RUN_FINISHED":
            if self.open:
                raise ValueError("Run has unclosed entities")
            outcome = event.outcome
            if outcome and outcome.type == "interrupt":
                interrupt_ids = [item.id for item in outcome.interrupts]
                if not interrupt_ids or len(interrupt_ids) != len(set(interrupt_ids)):
                    raise ValueError("Invalid interrupt identifiers")
            return
        if owner and not event_type.startswith("SUBAGENT_") and ("SUBAGENT", owner) not in self.open:
            raise ValueError("Unknown subagent owner")

        family, _, phase = event_type.rpartition("_")
        identifier_field = {
            "TEXT_MESSAGE": "message_id",
            "TOOL_CALL": "tool_call_id",
            "REASONING_MESSAGE": "message_id",
            "REASONING": "message_id",
            "SUBAGENT": "subagent_run_id",
            "STEP": "step_name",
        }.get(family)
        if identifier_field is None or phase not in {
            "START", "CONTENT", "ARGS", "END", "STARTED", "FINISHED", "ERROR",
        }:
            return
        identity = getattr(event, identifier_field, None)
        if family == "SUBAGENT":
            owner = (event.parent_subagent_run_id if phase == "STARTED"
                     else self.open.get((family, identity)))
            if owner and ("SUBAGENT", owner) not in self.open:
                raise ValueError("Unknown parent subagent")
        key = (family, owner, identity) if family in {"REASONING", "STEP"} else (family, identity)
        if phase in {"START", "STARTED"}:
            # A step names a graph node, which a loop enters again once it has finished; only an
            # open step may not start twice (as @ag-ui/client verifyEvents checks).
            can_reopen = family == "STEP" or (self.context.profile == WireProfile.AG_UI_1_0 and family in {
                "TEXT_MESSAGE", "TOOL_CALL",
            })
            if key in self.open or (key in self.seen and not can_reopen):
                raise ValueError("Repeated entity identifier")
            self.open[key] = owner
            self.seen.add(key)
            return
        if key not in self.open or (owner is not None and owner != self.open[key]):
            raise ValueError("Invalid event continuation")
        if phase in {"END", "FINISHED", "ERROR"}:
            if family == "SUBAGENT" and identity in self.open.values():
                raise ValueError("Subagent has unclosed entities")
            del self.open[key]


def ownbot_event(event: BaseEvent) -> BaseEvent | None:
    if event.type.value in {
        "RAW", "CUSTOM", "STEP_STARTED", "STEP_FINISHED", "STATE_SNAPSHOT", "STATE_DELTA",
    }:
        return None
    if event.type.value == "RUN_FINISHED" and event.outcome:
        if event.outcome.type == "cancelled":
            raise ValueError("The OwnBot profile cannot represent cancellation")
        if event.outcome.type == "success" and event.outcome.pending_tool_call_ids:
            event.outcome = event.outcome.model_copy(update={"pending_tool_call_ids": None})
    if event.type.value == "TOOL_CALL_RESULT" and isinstance(event.content, list):
        if any(part.type != "text" for part in event.content):
            logger.warning("OwnBot wire profile dropped non-text tool result parts")
        event.content = "".join(part.text for part in event.content if part.type == "text")
    for usage in getattr(event, "usage", None) or ():
        if usage.cache_write_input_tokens is not None:
            logger.warning("OwnBot wire profile dropped cache-write usage detail")
            usage.cache_write_input_tokens = None
    return event


async def encode_run(agent: RunAgent, context: RunContext) -> AsyncGenerator[str, None]:
    encoder = EventEncoder()
    order = EventOrder(context)
    terminal = None
    sent_bytes = 0
    try:
        async with aclosing(agent.run(context)) as events:
            async for event in events:
                # Revalidate subclass fields and remove diagnostics before anything leaves the agent.
                event = EVENT.validate_json(
                    event.model_dump_json(by_alias=True, exclude={"raw_event", "metadata"}),
                    strict=True,
                    extra="ignore",
                )
                if event.type.value == "RUN_STARTED":
                    event.input = None
                    event.protocol_version = "1.0" if context.profile == WireProfile.AG_UI_1_0 else None
                if event.type.value == "RUN_ERROR":
                    terminal = RunErrorEvent(message="Agent run failed", code="agent_failed", usage=event.usage)
                    break
                if terminal is not None:
                    raise ValueError("Unexpected event after terminal")
                order.check(event)
                if context.profile == WireProfile.OWNBOT:
                    event = ownbot_event(event)
                    if event is None:
                        continue
                if event.type.value == "RUN_FINISHED":
                    terminal = event
                    continue
                chunk = encoder.encode(event)
                size = len(chunk.encode())
                sent_bytes += size
                if size > MAX_EVENT_BYTES or sent_bytes > MAX_RUN_BYTES:
                    raise ValueError("Event stream exceeded its size limit")
                yield chunk
        if terminal is None:
            raise ValueError("Event stream ended without a terminal event")
        if context.profile == WireProfile.OWNBOT:
            terminal = ownbot_event(terminal)
        chunk = encoder.encode(terminal)
        if len(chunk.encode()) > MAX_EVENT_BYTES:
            raise ValueError("Terminal event exceeded its size limit")
        yield chunk
    except Exception:
        logger.warning("Agent run failed")
        yield encoder.encode(RunErrorEvent(message="Agent run failed", code="agent_failed"))
