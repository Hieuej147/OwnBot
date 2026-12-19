from collections.abc import Set

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

from ..lifecycle.reconcile import tool_result_positions

ABANDONED = "The tool call did not complete. Its effect is unknown."
NOT_APPROVED = "The approval was not granted. The action was not performed."


def _call_names(message: AIMessage) -> list[tuple[str | None, str]]:
    return [(call.get("id"), call["name"]) for call in message.tool_calls]


def _restore_omitted_calls(
    history: list[BaseMessage], saved: list[BaseMessage], unsettled: set[str], fresh_user: bool,
) -> None:
    represented = {
        call["id"] for message in history if isinstance(message, AIMessage) for call in message.tool_calls
    }
    missing = unsettled - represented
    if not missing:
        return
    latest_user = max((i for i, msg in enumerate(history) if isinstance(msg, HumanMessage)), default=len(history))
    for message in reversed(saved):
        if not isinstance(message, AIMessage):
            continue
        calls = [call for call in message.tool_calls if call["id"] in missing]
        if not calls:
            continue
        ids = {call["id"] for call in calls}
        missing -= ids
        parent = next((i for i, msg in enumerate(history) if msg.id == message.id), None)
        if parent is not None and isinstance(history[parent], AIMessage):
            replay = history[parent]
            history[parent] = replay.model_copy(update={"tool_calls": [*replay.tool_calls, *calls]})
            continue
        # A result can still be replayed even if the assistant call was dropped by the host.
        boundary = latest_user if fresh_user else len(history)
        boundary = next((i for i, msg in enumerate(history[:boundary])
                         if isinstance(msg, ToolMessage) and msg.tool_call_id in ids), boundary)
        history.insert(boundary, AIMessage(content="", tool_calls=calls))
        if boundary <= latest_user:
            latest_user += 1


def reconcile_history(
    messages: list[BaseMessage], saved: list[BaseMessage], pending: Set[str],
    denied: Set[str], fresh_user: bool,
) -> list[BaseMessage]:
    previous = {message.id: message for message in saved}
    unsettled = pending | denied
    unsettled_calls = {
        (call["id"], call["name"]): call for message in saved if isinstance(message, AIMessage)
        for call in message.tool_calls if call["id"] in unsettled
    }
    history = []
    for message in messages:
        stored = previous.get(message.id)
        if isinstance(message, AIMessage) and message.tool_calls:
            old_calls = unsettled_calls
            # The host can redact arguments when it replays the agent's own call.
            if isinstance(stored, AIMessage) and stored.content == message.content:
                if _call_names(stored) == _call_names(message):
                    history.append(stored)
                    continue
                old_calls = {(call["id"], call["name"]): call for call in stored.tool_calls} | old_calls
            message = message.model_copy(update={"tool_calls": [
                old_calls.get((call["id"], call["name"]), call) for call in message.tool_calls
            ]})
        history.append(message)
    _restore_omitted_calls(history, saved, unsettled, fresh_user)

    results = tool_result_positions(
        (([call["id"] for call in msg.tool_calls if call.get("id")] if isinstance(msg, AIMessage) else ()),
         msg.tool_call_id if isinstance(msg, ToolMessage) else None)
        for msg in history
    )
    calls_at = {
        call["id"]: index for index, msg in enumerate(history) if isinstance(msg, AIMessage)
        for call in msg.tool_calls
    }
    if not fresh_user and any(call_id not in results.get(calls_at.get(call_id), {}) for call_id in pending):
        raise ValueError("Continuation must contain every pending host tool result")

    last_user = max((i for i, msg in enumerate(history) if isinstance(msg, HumanMessage)), default=-1)
    following: dict[int, list[BaseMessage]] = {}
    moved: set[int] = set()
    for index, message in enumerate(history):
        if not isinstance(message, AIMessage) or not message.tool_calls:
            continue
        # Move a complete round together when results and a new user message are interleaved.
        if not (index < last_user or any(call["id"] in unsettled for call in message.tool_calls)):
            continue
        matches = results.get(index, {})
        group = following.setdefault(index, [])
        for call in message.tool_calls:
            call_id = call["id"]
            if call_id in matches:
                moved.add(matches[call_id])
                if call_id not in denied:
                    group.append(history[matches[call_id]])
                    continue
            if call_id and (call_id in unsettled or index < last_user):
                group.append(ToolMessage(
                    tool_call_id=call_id, name=call["name"], status="error",
                    content=NOT_APPROVED if call_id in denied else ABANDONED,
                ))

    return [item for i, msg in enumerate(history) if i not in moved for item in (msg, *following.get(i, ()))]
