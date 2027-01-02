import os
from typing import Literal

from langchain_core.tools import BaseTool
from langgraph.prebuilt import ToolRuntime
from langgraph.types import interrupt

from .inputs import answer_unknown_tool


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


Policy = Literal["ask", "allow"]


def native_tool(kind: Literal["read_only", "effect"], *,
                approval: Literal["inherit", "custom", "allow"] = "inherit", denied: str | None = None):
    """Mark a LangChain tool. Custom effects must check request_approval themselves."""
    def mark(tool: BaseTool) -> BaseTool:
        tool.metadata = {**(tool.metadata or {}), "ownbot_kind": kind,
                         "ownbot_approval": approval, "ownbot_denied": denied}
        return tool

    return mark


def resolve_policy(policy: Policy | None) -> Policy:
    if policy is None:
        return "ask" if os.getenv("AGENT_TOOL_POLICY_MODE") == "rules" else "allow"
    if policy not in ("ask", "allow"):
        raise ValueError("Expected ask or allow")
    return policy


def _prompt(tool: BaseTool, args: dict) -> str:
    # Only show declared field names. Even a harmless-looking string may contain a credential.
    schema = tool.tool_call_schema
    if isinstance(schema, dict):
        fields = schema.get("properties", {}).keys() & args.keys()
    else:
        fields = schema.model_fields.keys() & args.keys()
    summary = ", ".join(sorted(fields)) or f"{len(args)} arguments"
    if len(summary) > 80:
        summary = summary[:79] + "…"
    return f"Approve {tool.name} ({summary})?"


async def run_native(request, handler, *, policy: Policy):
    tool = request.tool
    if tool is None:
        return await answer_unknown_tool(request, handler)
    metadata = tool.metadata or {}
    if (policy == "ask" and metadata.get("ownbot_kind") != "read_only"
            and metadata.get("ownbot_approval") not in ("custom", "allow")):
        if not request_approval(request.runtime, _prompt(tool, request.tool_call["args"])):
            # Use a replacement tool so the adapter streams the denial as a tool result.
            message = metadata.get("ownbot_denied") or f"Approval denied for {tool.name}."
            return await answer_unknown_tool(request.override(tool=None), handler, message=message)
    return await handler(request)
