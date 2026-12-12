import { plainMentionText } from "@ownbot/contracts";

/** What the person sees of a group task's turn input in the bot's execution chat: who asked, where, what. */
export interface ChannelTaskPacketView { channelName: string; from: string; text: string; requestedBy: string | null; peers: string[] }

/**
 * The `ownbot.channel_task` user message the worker writes for a group task (runner channelTaskMessage),
 * read for display only; anything else is null and shows as typed.
 */
export function readChannelTaskPacket(text: string): ChannelTaskPacketView | null {
  if (!text.startsWith("{\"type\":\"ownbot.channel_task\"")) return null;
  try {
    const packet = JSON.parse(text) as {
      channel?: { name?: string }; task?: { requestedBy?: { name?: string } | null };
      otherMembersAnsweringThisRequest?: string[]; request?: { text?: string; author?: { name?: string | null } };
    };
    if (typeof packet.request?.text !== "string") return null;
    return {
      channelName: packet.channel?.name ?? "a group", from: packet.request.author?.name ?? "You", text: plainMentionText(packet.request.text),
      requestedBy: packet.task?.requestedBy?.name ?? null, peers: packet.otherMembersAnsweringThisRequest ?? [],
    };
  } catch {
    return null;
  }
}
