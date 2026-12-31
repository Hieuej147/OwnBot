"""Host tools a conversational agent usually allows. OwnBot decides which it offers and governs each call."""

QUESTION_HOST_TOOLS = frozenset({"ask_user", "ask_ui", "get_current_time"})
MEMORY_HOST_TOOLS = frozenset({"remember", "forget_memory", "search_memories", "recall_memory"})
SKILL_HOST_TOOLS = frozenset({"list_skills", "read_skill", "read_skill_file"})
BOT_HOST_TOOLS = frozenset({"list_agents", "send_message"})
GROUP_HOST_TOOLS = frozenset({
    "list_channels", "send_to_channel",
    "channel_history", "channel_assign", "channel_result", "channel_reply", "channel_transfer", "channel_cancel",
    # A group's shared memory, which OwnBot offers remote agents with the other group tools.
    "channel_remember", "channel_forget_memory",
})
ROUTINE_HOST_TOOLS = frozenset({"schedule_create", "schedule_update", "schedule_list", "schedule_cancel", "report_outcome"})
VISUAL_HOST_TOOLS = frozenset({"ui_show", "ui_update", "ui_close", "html_render"})
CATALOG_HOST_TOOLS = frozenset({"tool_search", "tool_describe", "tool_call"})
# OwnBot shortens a result over 64 KiB and names this tool in the notice, so an agent can read the rest.
RESULT_HOST_TOOLS = frozenset({"read_tool_result"})
# The bot's own chat history; OwnBot leaves these out of group work and of turns for outside senders.
HISTORY_HOST_TOOLS = frozenset({"history_search", "history_read"})

CHAT_HOST_TOOLS = (
    QUESTION_HOST_TOOLS | MEMORY_HOST_TOOLS | SKILL_HOST_TOOLS | BOT_HOST_TOOLS
    | GROUP_HOST_TOOLS | VISUAL_HOST_TOOLS | CATALOG_HOST_TOOLS | RESULT_HOST_TOOLS | HISTORY_HOST_TOOLS
)
