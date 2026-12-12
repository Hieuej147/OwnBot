import type { PendingChatQueueItem } from "@ownbot/contracts";
import { ApiError } from "../../api/client.js";

export { changeChatMessage, enqueueChatMessage, type ChatQueueAction } from "../../api/chat-queue.js";

/** The host answered and refused the request (4xx): nothing was queued or changed. */
export function isRefusedRequest(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

/** What happens to the waiting messages: all of them go into the running turn, or they wait for a run after it. */
export function queueHeading(queue: readonly PendingChatQueueItem[], waiting: boolean): { title: string; detail: string } {
  if (queue.length > 0 && queue.every((item) => item.status === "steering")) return { title: "Steering", detail: "Goes into the bot's current turn." };
  return { title: "Queued", detail: waiting ? "Waiting for approval." : "Runs when the bot finishes." };
}
