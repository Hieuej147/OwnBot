// Line wording adapted from OpenBot (MIT, Copyright (c) 2026 CopilotKit).
import {
  ownBotCatalogId, PROVIDER_ACTIVITY_TOOL, redactCliOutput, RUN_AGENT_TOOL, storedCallTarget,
} from "@ownbot/contracts";
import { hostOf } from "./approval-rules.ts";
import { readToolName } from "./tool-name.ts";
import { toolResultText } from "./tool-result.ts";
import { composioToolLabel, storedToolError, toolCardState, type ToolCardInput } from "./tool-state.ts";

const command = ["command", "cmd", "CommandLine"];
const path = ["file_path", "filePath", "path", "paths", "sourcePath", "filename"];
const query = ["query", "pattern", "search_query", "queries"];
const title = ["title", "name", "description", "subject"];
const browser = ["title", "url", "query", "ref"];
const assignment = ["description", "task", "prompt", "agent_id", "agentId", "subagent_type"];
const processIds = ["processId", "jobId", "session_id"];

const categories = {
  terminal: [
    ["Ran a command", command, "run_command bash exec exec_command commandexecution shell shell_command my_computer_run_command"],
    ["Read command output", processIds, "command_job_status my_computer_command_output write_stdin bashoutput"],
    ["Stopped a command", processIds, "cancel_command_job my_computer_command_stop killbash"],
  ],
  file: [
    ["Read a file", path, "read read_file my_computer_read_file read_skill_file notebookread view"],
    ["Read the rest of a tool result", [], "read_tool_result"],
    ["Listed files", path, "ls list_files my_computer_list_files"],
    ["Found files", ["pattern", "glob", ...path], "find glob my_computer_find_files"],
    ["Searched files", [...query, ...path], "grep search my_computer_search"],
    ["Read a skill", ["skillId", ...path], "read_skill"],
    ["Listed skills", [], "list_skills"],
    ["Attached files", path, "attach_files"],
    ["Fetched a file", [...path, "attachmentId"], "channel_fetch_file"],
    ["Copied a file to OwnBot", path, "my_computer_send_file"],
  ],
  "file-pencil": [
    ["Wrote a file", path, "write write_file my_computer_write_file"],
    ["Edited a file", path, "edit multiedit replace filechange my_computer_edit_file notebookedit"],
    ["Applied a patch", path, "apply_patch my_computer_apply_patch"],
    ["Deleted a file or folder", path, "my_computer_delete"],
    ["Moved a file or folder", path, "my_computer_move"],
    ["Copied a file to your computer", path, "my_computer_receive_file"],
    ["Created a skill", path, "create_skill"],
    ["Updated a skill", path, "update_skill"],
  ],
  world: [
    ["Opened a page", browser, "browser_navigate computer_navigate browser_open open_page"],
    ["Read a page", browser, "computer_read browser_read"],
    ["Inspected a page", browser, "browser_snapshot computer_snapshot"],
    ["Acted on a page", browser, "browser_act browser"],
    ["Clicked on a page", browser, "computer_click browser_click"],
    ["Filled in a field", browser, "computer_type browser_type"],
    ["Pressed a key", ["key", ...browser], "computer_key browser_key"],
    ["Scrolled a page", browser, "computer_scroll browser_scroll"],
  ],
  search: [["Searched the web", query, "web_search websearch googlewebsearch google_web_search"]],
  link: [
    ["Fetched a page", ["url"], "fetch_url fetchurl web_fetch webfetch"],
    ["Called an API with a saved key", ["url"], "secret_request"],
  ],
  photo: [["Generated an image", ["prompt", ...title], "generate_image image_gen imagegen"]],
  brain: [
    ["Saved a memory", ["key", ...title], "remember messaging_remember channel_remember"],
    ["Forgot a memory", ["key", "memoryId", ...title], "forget_memory messaging_forget_memory channel_forget_memory"],
    ["Searched memories", query, "search_memories"],
    ["Recalled a memory", query, "recall_memory"],
  ],
  checklist: [
    ["Created a task", title, "task_create taskcreate"],
    ["Updated a task", ["taskId", ...title], "task_update taskupdate"],
    ["Read a task", ["taskId"], "taskget taskoutput"],
    ["Listed tasks", [], "tasklist"],
    ["Updated the plan", title, "todowrite todo_write update_plan plan write_todos"],
    ["Entered plan mode", [], "enterplanmode"],
    ["Exited plan mode", [], "exitplanmode"],
    ["Assigned a task", title, "channel_assign"],
    ["Reported a task result", title, "channel_result"],
    ["Transferred a task", title, "channel_transfer"],
    ["Cancelled a task", title, "channel_cancel"],
  ],
  calendar: [
    ["Checked the time", ["timeZone"], "get_current_time"],
    ["Created a routine", title, "schedule_create channel_create_routine"],
    ["Updated a routine", ["scheduleId", ...title], "schedule_update channel_update_routine"],
    ["Listed routines", [], "schedule_list channel_list_routines"],
    ["Removed a routine", ["scheduleId", ...title], "schedule_cancel channel_delete_routine"],
    ["Reported a routine outcome", title, "report_outcome"],
    ["Scheduled a task continuation", ["taskId", ...title], "task_continue"],
    ["Waited for an event", title, "await_event"],
    ["Listed waits", [], "list_waits"],
    ["Closed a wait", ["waitId"], "close_wait"],
  ],
  "device-desktop": [
    ["Took a screenshot", [], "my_computer_screenshot screenshot"],
    ["Saved a screenshot", path, "computer_save_screenshot"],
    ["Inspected the desktop", [], "computer_observe"],
    ["Interacted with the desktop", ["app", "action", ...path], "computer_act computer_use"],
    ["Listed windows", ["app"], "my_computer_windows"],
    ["Activated a window", [], "my_computer_activate_window"],
    ["Clicked an app control", [], "my_computer_click"],
    ["Typed text", [], "my_computer_type"],
    ["Read app controls", [], "my_computer_ui_tree"],
    ["Set control text", [], "my_computer_set_value"],
    ["Pressed keys", [], "my_computer_key"],
    ["Scrolled", [], "my_computer_scroll"],
    ["Dragged", [], "my_computer_drag"],
    ["Moved the pointer", [], "my_computer_move_pointer"],
    ["Rendered a page", title, "html_render"],
    ["Showed a visual", title, "ui_show"],
    ["Updated a visual", title, "ui_update"],
    ["Closed a visual", title, "ui_close"],
  ],
  robot: [
    ["Ran a subagent", assignment, "agent task spawn_agent subagent run_subagent"],
    ["Messaged a subagent", assignment, "send_input"],
    ["Waited for a subagent", assignment, "wait wait_agent"],
    ["Closed a subagent", assignment, "close_agent"],
    ["Resumed a subagent", assignment, "resume_agent"],
    ["Listed bots", [], "list_agents"],
    ["Messaged a bot", ["botName", "botId", ...title], "send_message"],
    ["Interrupted a bot", ["botName", "botId", ...title], "interrupt_agent"],
    ["Ran a remote agent", title, "remote_agent"],
    ["Used a provider tool", title, "run_agent_tool ownbot_provider_activity provider_session"],
  ],
  "message-question": [
    ["Asked a question", ["question", ...title], "ask_user askuserquestion request_user_input"],
    ["Asked for confirmation", title, "ask_ui"],
    ["Asked for a takeover", ["reason"], "request_takeover"],
    ["Asked for a saved key", ["name"], "request_secret teach_protected_input"],
    ["Read chat history", title, "history_read channel_history"],
    ["Searched chat history", query, "history_search"],
    ["Renamed the chat", title, "rename_thread"],
    ["Replied to a group", title, "channel_reply"],
    ["Sent a group message", title, "send_to_channel"],
    ["Listed groups", [], "list_channels"],
    ["Created a group", title, "create_channel"],
    ["Updated a group", title, "update_channel channel_set_instructions"],
    ["Added a group member", title, "channel_add_member"],
    ["Removed a group member", title, "channel_remove_member"],
  ],
  plug: [
    ["Searched for tools", [...query, "group"], "toolsearch tool_search connectors_search_tools"],
    ["Read tool details", ["id"], "tool_describe connectors_load_tool"],
    ["Called a tool", ["id"], "tool_call connectors_execute_tool"],
    ["Listed MCP resources", ["server"], "list_mcp_resources listmcpresources"],
    ["Read an MCP resource", ["server", "uri"], "read_mcp_resource readmcpresource"],
    ["Used an MCP tool", ["server"], "mcptoolcall"],
    ["Listed saved keys", [], "list_secrets"],
    ["Forgot a saved key", ["name"], "forget_secret"],
  ],
} satisfies Record<string, [label: string, fields: string[], names: string][]>;
export type ToolIcon = keyof typeof categories;

const tools = new Map<string, { icon: ToolIcon; label: string; fields: string[] }>();
for (const icon of Object.keys(categories) as ToolIcon[]) {
  for (const [label, fields, names] of categories[icon]) {
    for (const name of names.split(" ")) tools.set(name, { icon, label, fields });
  }
}

/** Exact mapping, before applying the fallback for third-party tool names. */
export function mappedToolIcon(name: string): ToolIcon | undefined {
  return tools.get(name.toLowerCase())?.icon;
}

type Args = Record<string, unknown>;
function record(value: unknown): Args {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Args : {};
}

function inputDetail(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
    value = items.length ? items.join(", ") : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return;
  return redactCliOutput(value).replace(/\s+/g, " ").trim();
}

type TraceCall = { toolName: string; argsText: string; args?: Args; result?: unknown };

export function traceCallInput(part: TraceCall): { name: string; args: Args } {
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  let { name } = target;
  let args = target.name === part.toolName ? part.args ?? record(target.arguments) : record(target.arguments);
  if (name === PROVIDER_ACTIVITY_TOOL && typeof args.tool === "string") {
    name = args.tool;
    args = record(args.input);
    if (args.kind === "mcp" && typeof args.server === "string") {
      return { name: name.startsWith("mcp__") ? name : `mcp__${args.server}__${name}`, args: record(args.rawInput) };
    }
  }
  // Provider adapters may wrap an ACP call or an approval for a native tool.
  if (name === RUN_AGENT_TOOL) {
    if (typeof args.providerTool === "string" && mappedToolIcon(args.providerTool)) name = args.providerTool;
    else if (typeof args.kind === "string") {
      name = ({ execute: "bash", read: "read", edit: "edit", delete: "my_computer_delete",
        move: "my_computer_move", search: "grep", fetch: "webfetch", network: "fetch_url" } as Record<string, string>)[args.kind] ?? name;
    }
    args = { ...args, ...record(args.rawInput) };
  }
  const ownBotMcp = /^(?:mcp__)(ownbot(?:_browser)?)__(.+)$/.exec(name);
  if (ownBotMcp) name = ownBotCatalogId(`${ownBotMcp[1]}.${ownBotMcp[2]}`);
  return { name, args };
}

export function toolLineContent(part: TraceCall, approvalMetadata?: unknown): { icon: ToolIcon; label: string; detail?: string | undefined } {
  const { name, args } = traceCallInput(part);
  const tool = tools.get(name.toLowerCase());
  if (tool) {
    const { icon, label, fields } = tool;
    const nestedAction = record(Array.isArray(args.actions) ? args.actions[0] : args.action);
    const patch = args.patch ?? args.patchText ?? args.input;
    const patchPaths = typeof patch === "string"
      ? Array.from(patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm), ([, file]) => file)
      : undefined;
    for (const key of fields) {
      const raw = args[key] ?? nestedAction[key] ?? (key === "paths" ? patchPaths : undefined);
      const detail = key === "url" ? (typeof raw === "string" ? hostOf(raw) : undefined) : inputDetail(raw);
      if (detail) return { icon, label, detail };
    }
    return { icon, label };
  }
  const composio = composioToolLabel(name, { approvalMetadata, result: part.result });
  if (composio) {
    const slug = composio.tool.replace(new RegExp(`^${composio.toolkit.replace(/[^\w-]/g, "")}_`, "i"), "");
    const named = readToolName(`mcp__${composio.toolkit}__${slug}`);
    const label = named.label.replace(/^Create issue$/, "Created an issue")
      .replace(/^Create (event|file|message)$/, (_match, noun: string) => `Created ${noun === "event" ? "an" : "a"} ${noun}`)
      .replace(/^Create\b/, "Created").replace(/^Search\b/, "Searched").replace(/^Send message$/, "Sent a message").replace(/^Send\b/, "Sent");
    return { icon: "plug", label, detail: named.detail };
  }
  return { icon: "plug", ...readToolName(name) };
}

export function toolLineOutcome(input: ToolCardInput) {
  const state = toolCardState(input);
  const text = input.result === undefined ? undefined : toolResultText(input.result);
  const marker = "Refused.";
  const refusal = text?.startsWith(marker) ?? false;
  const result = record(input.result);
  const error = storedToolError(input.artifact) ?? input.liveError ?? result.error;
  const refused = state === "rejected" || refusal || result.refused === true || result.screenReason === "denied" || error === "action_refused" || error === "refused" || error === "denied" || error === "policy_denied";
  const failed = !refused && (state === "failed" || result.ok === false ||
    text?.startsWith("The vendor reported an error:") || text?.startsWith("That tool could not be called") ||
    text?.startsWith("Error:") || state === "expired" || state === "cancelled" || state === "stopped");
  return {
    state,
    refused,
    failed: Boolean(failed),
    running: state === "running" && !refused && !failed,
    result: refusal ? text?.slice(marker.length).trim() : text,
  };
}

export function toolLineLabel(label: string, { refused, failed }: { refused?: boolean | undefined; failed?: boolean | undefined }) {
  return refused ? `Blocked: ${label}` : failed ? `${label}, didn't work` : label;
}
