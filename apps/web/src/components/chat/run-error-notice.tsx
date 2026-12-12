import { useAuiState } from "@assistant-ui/react";
import { IconAlertCircle, IconX } from "@tabler/icons-react";
import { IconButton } from "../ui/icon-button";
import { useRunError, useRunErrorStore } from "../../lib/chat/run-errors";

/**
 * A compact notice under the messages when the last run of this chat failed (rate limit, bad
 * credentials, timeout, …). It goes away when dismissed or when the next run begins.
 */
export default function RunErrorNotice() {
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const store = useRunErrorStore();
  const error = useRunError(threadKey);

  if (!error) return null;
  return (
    <div role="alert" className="my-3 flex items-start gap-2 rounded-2xl border border-border bg-surface px-4 py-3 text-sm shadow-card">
      <IconAlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 grow">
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
