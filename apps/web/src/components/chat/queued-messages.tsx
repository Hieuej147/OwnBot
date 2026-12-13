import { useEffect, useState } from "react";
import { useBlocker } from "react-router-dom";
import type { PendingChatQueueItem } from "@ownbot/contracts";
import { queueHeading, type ChatQueueAction } from "../../lib/chat/chat-queue";
import { chatPath } from "../../app/routes";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import FileChips from "./file-chips";

const reasons = {
  provider_unsupported: "This provider cannot take messages mid-turn; it runs next.",
  steer_failed: "Could not steer; it runs next.",
};

type QueueAction = (id: string, action: ChatQueueAction) => Promise<boolean>;

function QueueRow({ message, canSteer, onAction }: {
  message: PendingChatQueueItem;
  canSteer: boolean;
  onAction: QueueAction;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const steering = message.status === "steering";
  async function act(action: ChatQueueAction) {
    setSaving(true);
    try {
      if (await onAction(message.id, action)) setDraft(null);
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="flex flex-wrap items-start gap-2">
      <div className="min-w-0 grow basis-40">
        {draft !== null && !steering
          ? <textarea aria-label="Edit queued message" className="w-full rounded border border-input bg-background p-1"
              value={draft} onChange={(event) => setDraft(event.target.value)} disabled={saving} />
          : <p className="line-clamp-3 whitespace-pre-wrap break-words py-1">{message.text}</p>}
        {steering && <p className="text-xs text-muted-foreground">Steering…</p>}
        {message.reason && <p className="text-xs text-muted-foreground">{reasons[message.reason]}</p>}
        {message.attachments?.length ? <>
          {draft !== null && <p className="text-xs text-muted-foreground">Files will be kept.</p>}
          <FileChips attachments={message.attachments} />
        </> : null}
      </div>
      {!steering && (draft !== null
        ? <div className="flex gap-1">
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setDraft(null)}>Cancel edit</Button>
            <Button type="button" size="sm" disabled={saving || (!draft.trim() && !message.attachments?.length)} onClick={() => void act({ kind: "edit", text: draft })}>Save</Button>
          </div>
        : <div className="flex flex-wrap gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(message.text)}>Edit</Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void act({ kind: "move-first" })}>Move first</Button>
            {canSteer && <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void act({ kind: "steer" })}>Steer</Button>}
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void act({ kind: "cancel" })}>Remove</Button>
          </div>)}
    </li>
  );
}

export function QueuedMessages({ queue, waiting, canSteer, mode, onAction }: {
  queue: readonly PendingChatQueueItem[];
  waiting: boolean;
  canSteer: boolean;
  mode: "queue" | "steer";
  onAction: QueueAction;
}) {
  if (queue.length === 0) return null;
  const heading = queueHeading(queue, waiting);
  return (
    <section aria-label="Queued messages" className="mb-2 rounded-xl border border-border bg-surface px-3 py-2 text-sm shadow-xs">
      <p className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{heading.title}</span> · {heading.detail}
      </p>
      <ul className="mt-1 flex flex-col gap-1">
        {queue.map((message) => <QueueRow key={message.id} message={message} onAction={onAction}
          canSteer={!message.voice && !message.attachments?.length && canSteer && message.reason !== "provider_unsupported" && (mode === "queue" || message.reason === "steer_failed")} />)}
      </ul>
    </section>
  );
}

/**
 * A send whose answer was lost before the server could confirm it: it may be stored already, so it
 * is shown, not re-sent. Check the chat, then take the text back to send again or dismiss it.
 */
export function UnconfirmedMessage({ text, files = [], onEdit, onDismiss }: { text: string; files?: string[]; onEdit: () => void; onDismiss: () => void }) {
  return (
    <section aria-label="Unconfirmed message" role="alert" className="mb-2 rounded-xl border border-border bg-surface px-3 py-2 text-sm shadow-xs">
      <p className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Not confirmed</span> · The connection dropped before the bot confirmed this
        message. Check the chat before sending it again.
      </p>
      <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words py-1">{text}</p>
      {files.length > 0 && <ul aria-label="Files" className="break-words">{files.map((name, index) => <li key={index}>{name}</li>)}</ul>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onEdit}>
          Edit and resend
        </Button>
        <Button variant="outline" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </section>
  );
}

/** Keep the text of an unconfirmed send available until the person checks it. */
export function UnconfirmedLeaveGuard({ active, threadId }: { active: boolean; threadId: string | undefined }) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    active && nextLocation.pathname !== (threadId ? chatPath(threadId) : currentLocation.pathname));
  useEffect(() => {
    if (!active) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [active]);
  const blocked = blocker.state === "blocked";
  return (
    <Dialog open={blocked} onOpenChange={(open) => !open && blocked && blocker.reset()}>
      <DialogContent>
        <DialogTitle>Leave this chat?</DialogTitle>
        <DialogDescription>Your last message is unconfirmed. Check the chat before sending it again.</DialogDescription>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => blocked && blocker.reset()}>Stay</Button>
          <Button onClick={() => blocked && blocker.proceed()}>Leave</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
