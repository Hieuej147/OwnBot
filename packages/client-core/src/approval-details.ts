import { FETCH_URL_TOOL, QueueBotMessageSchema, SEND_BOT_MESSAGE_TOOL, SEND_TO_CHANNEL_TOOL, SendToChannelInputSchema, providerWebTool, storedCallTarget } from "@ownbot/contracts";

export interface ApprovalDetail {
  label: "Destination" | "Recipients" | "Message" | "Attachments";
  value: string;
}

export function approvalDetails(
  call: { name: string; arguments: string },
  botName: (id: string) => string | undefined = () => undefined,
): ApprovalDetail[] {
  const target = storedCallTarget(call);
  const web = providerWebTool(target.name) === FETCH_URL_TOOL;
  if (!web && target.name !== SEND_TO_CHANNEL_TOOL && target.name !== SEND_BOT_MESSAGE_TOOL) return [];
  let args: unknown;
  try { args = JSON.parse(target.arguments); } catch { return []; }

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
