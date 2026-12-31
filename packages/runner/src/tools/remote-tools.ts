import {
  ASK_UI_TOOL, ASK_USER_TOOL, BOT_MEMORY_TOOLS, LIST_BOT_PEERS_TOOL, MESSAGING_MEMORY_TOOLS,
  REPORT_ROUTINE_OUTCOME_TOOL, SEND_BOT_MESSAGE_TOOL, SKILL_READ_TOOLS,
} from "@ownbot/contracts";
import type { RemoteDataKind } from "../env.ts";
import { HISTORY_TOOLS } from "./builtin/history.ts";
import { READ_TOOL_RESULT_TOOL } from "./tool-result-recovery.ts";

/** Fixed OwnBot tools available to external agents. Run surfaces, leases and policy still apply.
 * Run preparation adds rich UI and the catalog (including granted connections) separately.
 * Any other name an agent calls is its own tool, even one a CLI bot also has (run_command, read_file).
 */
const remoteTools: ReadonlySet<string> = new Set([
  "get_current_time", READ_TOOL_RESULT_TOOL, ASK_USER_TOOL, ASK_UI_TOOL, ...HISTORY_TOOLS,
  LIST_BOT_PEERS_TOOL, SEND_BOT_MESSAGE_TOOL, "list_channels", "send_to_channel",
  "channel_history", "channel_assign", "channel_result", "channel_reply", "channel_transfer", "channel_cancel",
  "channel_remember", "channel_forget_memory",
  "schedule_create", "schedule_update", "schedule_list", "schedule_cancel", REPORT_ROUTINE_OUTCOME_TOOL,
]);
const remoteMemoryTools: ReadonlySet<string> = new Set([...BOT_MEMORY_TOOLS, ...MESSAGING_MEMORY_TOOLS]);

export function offersRemoteTool(name: string, data?: ReadonlySet<RemoteDataKind>): boolean {
  return remoteTools.has(name) || (data?.has("memory") === true && remoteMemoryTools.has(name)) ||
    (data?.has("skills") === true && SKILL_READ_TOOLS.includes(name));
}
