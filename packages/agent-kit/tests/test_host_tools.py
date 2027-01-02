from ownbot_agent_kit import (
    BOT_HOST_TOOLS,
    CATALOG_HOST_TOOLS,
    CHAT_HOST_TOOLS,
    GROUP_HOST_TOOLS,
    HISTORY_HOST_TOOLS,
    MEMORY_HOST_TOOLS,
    QUESTION_HOST_TOOLS,
    RESULT_HOST_TOOLS,
    ROUTINE_HOST_TOOLS,
    SKILL_HOST_TOOLS,
    VISUAL_HOST_TOOLS,
)


def test_chat_host_tools_keep_the_default_allowlist():
    assert CHAT_HOST_TOOLS == {
        "ask_user", "ask_ui", "get_current_time",
        "remember", "forget_memory", "search_memories", "recall_memory",
        "list_skills", "read_skill", "read_skill_file",
        "list_agents", "send_message", "list_channels", "send_to_channel",
        "channel_history", "channel_assign", "channel_result", "channel_reply", "channel_transfer", "channel_cancel",
        "channel_remember", "channel_forget_memory",
        "ui_show", "ui_update", "ui_close", "html_render", "tool_search", "tool_describe", "tool_call",
        # OwnBot shortens results over 64 KiB and points the agent here for the rest.
        "read_tool_result",
        # A bot reads its own chat history; OwnBot keeps it out of group work and outside senders.
        "history_search", "history_read",
    }


def test_groups_are_disjoint_and_can_be_combined():
    groups = (
        QUESTION_HOST_TOOLS, MEMORY_HOST_TOOLS, SKILL_HOST_TOOLS, BOT_HOST_TOOLS,
        GROUP_HOST_TOOLS, VISUAL_HOST_TOOLS, CATALOG_HOST_TOOLS, RESULT_HOST_TOOLS, HISTORY_HOST_TOOLS,
    )
    assert all(isinstance(group, frozenset) and group for group in groups)
    assert frozenset.union(*groups) == CHAT_HOST_TOOLS
    assert sum(map(len, groups)) == len(CHAT_HOST_TOOLS)
    assert QUESTION_HOST_TOOLS | SKILL_HOST_TOOLS == {
        "get_current_time", "ask_user", "ask_ui", "list_skills", "read_skill", "read_skill_file",
    }
    assert CHAT_HOST_TOOLS.isdisjoint(ROUTINE_HOST_TOOLS)
    assert ROUTINE_HOST_TOOLS == {
        "schedule_create", "schedule_update", "schedule_list", "schedule_cancel", "report_outcome",
    }
