from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing, asynccontextmanager
import logging
from threading import Lock

from ag_ui.core.events import BaseEvent, Event, RunErrorEvent
from ag_ui.encoder import EventEncoder
from pydantic import TypeAdapter

from .event_order import EventOrder
from .run_context import ResumeUnavailable, RunAgent, RunContext
from .settings import WireProfile

logger = logging.getLogger(__name__)
EVENT = TypeAdapter(Event)
MAX_EVENT_BYTES = 1024 * 1024
MAX_RUN_BYTES = 16 * 1024 * 1024
MODEL_ERROR_CODES = frozenset({"model_rate_limited", "model_access", "model_rejected", "model_unavailable"})
_cache_write_notice = Lock()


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
            if _cache_write_notice.acquire(blocking=False):
                logger.warning("OwnBot wire profile dropped cache-write usage detail")
            usage.cache_write_input_tokens = None
    return event


@asynccontextmanager
async def _run_events(agent: RunAgent, context: RunContext, cleanup: Callable[[], Awaitable[None]] | None):
    try:
        async with aclosing(agent.run(context)) as events:
            yield events
    finally:
        if cleanup is not None:
            await cleanup()


async def encode_run(
    agent: RunAgent, context: RunContext, *, cleanup: Callable[[], Awaitable[None]] | None = None,
) -> AsyncGenerator[str, None]:
    encoder = EventEncoder()
    order = EventOrder(context)
    terminal = None
    sent_bytes = 0
    try:
        async with _run_events(agent, context, cleanup) as events:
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
                    code = event.code if event.code in MODEL_ERROR_CODES else "agent_failed"
                    terminal = RunErrorEvent(message="Agent run failed", code=code, usage=event.usage)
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
    except ResumeUnavailable:
        yield encoder.encode(RunErrorEvent(
            message="This approval is no longer available. Send a new message to continue.",
            code="approval_unavailable",
        ))
    except Exception:
        logger.warning("Agent run failed")
        yield encoder.encode(RunErrorEvent(message="Agent run failed", code="agent_failed"))
