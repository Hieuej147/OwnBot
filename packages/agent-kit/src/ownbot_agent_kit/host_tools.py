"""Host tools a conversational agent usually allows. OwnBot decides which it offers and governs each call."""

CHAT_HOST_TOOLS = frozenset({
    "ask_user", "ask_ui", "get_current_time",
    "remember", "forget_memory", "search_memories", "recall_memory",
    "list_skills", "read_skill", "read_skill_file",
    "list_agents", "send_message", "list_channels", "send_to_channel",
    "channel_history", "channel_assign", "channel_result", "channel_reply", "channel_transfer", "channel_cancel",
    "ui_show", "ui_update", "ui_close",
    "tool_search", "tool_describe", "tool_call",
})
