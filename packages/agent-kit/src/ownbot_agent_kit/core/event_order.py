from ag_ui.core.events import BaseEvent

from .run_context import RunContext
from .settings import WireProfile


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
