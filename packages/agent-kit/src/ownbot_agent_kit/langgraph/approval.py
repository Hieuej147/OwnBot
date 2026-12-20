from langgraph.prebuilt import ToolRuntime
from langgraph.types import interrupt


def request_approval(runtime: ToolRuntime, message: str) -> bool:
    """Pause a native tool before its effect and continue only on a literal approval."""
    decision = interrupt({
        "reason": "tool_call",
        "toolCallId": runtime.tool_call_id,
        "message": message,
        "responseSchema": {
            "type": "object", "properties": {"approved": {"type": "boolean"}}, "required": ["approved"],
        },
    })
    return isinstance(decision, dict) and decision.get("approved") is True
