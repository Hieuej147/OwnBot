import { runActivityParts, runStatus } from "@ownbot/client-core";
import type { ThreadMessage } from "@assistant-ui/react";

export function threadActivityParts(messages: readonly ThreadMessage[], running: boolean, liveApproval = false) {
  const activity = runActivityParts(messages, running, liveApproval);
  return { ...activity, status: (options: Parameters<typeof runStatus>[1]) => running ? runStatus(activity, options) : undefined };
}
