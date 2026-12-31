// Stopped notice adapted from OpenBot (MIT, Copyright (c) 2026 CopilotKit).
import { useAuiState } from "@assistant-ui/react";
import { avatarMotion, runFailure } from "@ownbot/client-core";
import { IconX } from "@tabler/icons-react";
import type { Bot } from "../../lib/bots/types";
import { Avatar } from "../bots/bot-avatar";
import { IconButton } from "../ui/icon-button";
import { useRunError, useRunErrorStore } from "../../lib/chat/run-errors";

/**
 * A compact notice under the messages when the last run of this chat failed (rate limit, bad
 * credentials, timeout, …). It goes away when dismissed or when the next run begins.
 */
export default function RunErrorNotice({ bot }: { bot: Bot }) {
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const store = useRunErrorStore();
  const error = useRunError(threadKey);

  if (!error) return null;
  return (
    <div role="alert" data-testid="transcript-stopped" className="my-3 flex items-start gap-2 text-sm text-destructive">
      <Avatar bot={bot} size="sm" className="size-6 shrink-0" motion={avatarMotion({ failure: runFailure(error.kind) })} aria-hidden="true" />
      <p className="min-w-0">
        <span className="font-semibold">{error.title}.</span> {error.hint}
      </p>
      <IconButton
        label="Dismiss error"
        icon={<IconX />}
        className="-my-1 -mr-1 size-7"
        onClick={() => store.clear(threadKey)}
      />
    </div>
  );
}
