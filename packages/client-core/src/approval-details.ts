import { FETCH_URL_TOOL, QueueBotMessageSchema, SEND_BOT_MESSAGE_TOOL, SEND_TO_CHANNEL_TOOL, SendToChannelInputSchema, UserComputerDestinationSchema, providerWebTool, storedCallTarget } from "@ownbot/contracts";

export interface ApprovalDetail {
  label: "Destination" | "Recipients" | "Message" | "Attachments" | "Write mode";
  value: string;
}

export function approvalDetails(
  call: { name: string; arguments: string },
  botName: (id: string) => string | undefined = () => undefined,
): ApprovalDetail[] {
  const target = storedCallTarget(call);
  const web = providerWebTool(target.name) === FETCH_URL_TOOL;
  const desktopWrite = target.name === "my_computer_write_file" || target.name === "my_computer_receive_file";
  const desktopMutation = ["my_computer_edit_file", "my_computer_apply_patch", "my_computer_delete", "my_computer_move"].includes(target.name);
  if (!desktopWrite && !desktopMutation && !web && target.name !== SEND_TO_CHANNEL_TOOL && target.name !== SEND_BOT_MESSAGE_TOOL) return [];
  let args: unknown;
  try { args = JSON.parse(target.arguments); } catch { return []; }

  if (desktopWrite) {
    const destination = UserComputerDestinationSchema.strip().safeParse(args);
    if (!destination.success) return [];
    const { path, mode } = destination.data;
    return [{ label: "Destination", value: path }, { label: "Write mode", value: mode }];
  }

  if (desktopMutation) {
    if (!args || typeof args !== "object") return [];
    const path = "path" in args && typeof args.path === "string" ? args.path
      : target.name === "my_computer_apply_patch" ? "~" : undefined;
    if (!path) return [];
    const value = "target" in args && typeof args.target === "string" ? `${path} → ${args.target}` : path;
    return [{ label: "Destination", value }];
  }

  if (web) {
    if (!args || typeof args !== "object" || !("url" in args) || typeof args.url !== "string") return [];
    try {
      const url = new URL(args.url);
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return [];
      return [{ label: "Destination", value: url.origin }];
    } catch { return []; }
  }

  const send = (target.name === SEND_TO_CHANNEL_TOOL ? SendToChannelInputSchema : QueueBotMessageSchema).safeParse(args);
  if (!send.success) return [];
  const { recipientAgentIds, text, paths } = send.data;
  const details: ApprovalDetail[] = [];
  if ("channelId" in send.data) details.push({ label: "Destination", value: send.data.channelId });
  details.push({ label: "Recipients", value: recipientAgentIds?.length
    ? recipientAgentIds.map((id) => botName(id) ?? id).join(", ")
    : "Assigned by the group" });
  details.push({ label: "Message", value: text });
  if (paths?.length) details.push({ label: "Attachments", value: paths.join("\n") });
  return details;
}
