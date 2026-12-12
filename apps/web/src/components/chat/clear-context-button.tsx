import { useState } from "react";
import { IconEraser } from "@tabler/icons-react";
import { useClearThreadContext } from "../../lib/threads/mutations";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { IconButton } from "../ui/icon-button";

export default function ClearContextButton({ threadId, disabled }: { threadId: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const { mutation, error } = useClearThreadContext();

  return (
    <>
      <IconButton label="Clear context" icon={<IconEraser />} disabled={disabled || mutation.isPending}
        onClick={() => { mutation.reset(); setOpen(true); }} />
      {mutation.isSuccess ? <span className="sr-only" role="status">Chat context cleared.</span> : null}
      {open ? <ConfirmDialog
        title="Clear context?"
        description="The bot will start fresh on its next turn. Earlier messages will be hidden here. You can reveal them with Show earlier messages."
        confirmLabel="Clear context"
        busy={mutation.isPending}
        error={error}
        onConfirm={() => mutation.mutate(threadId, { onSuccess: () => setOpen(false) })}
        onCancel={() => setOpen(false)}
      /> : null}
    </>
  );
}
