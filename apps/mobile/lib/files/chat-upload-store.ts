import { chatUploadError } from "@ownbot/client-core";
import type { Attachment } from "@ownbot/contracts";
import { HostResponseError } from "../api/json";
import type { PickedChatFile } from "./chat-uploads";

export type DraftFile = PickedChatFile & {
  id: string;
  mediaType: Attachment["mediaType"];
  state: "waiting" | "pending" | "ready" | "failed";
  artifactId?: string;
  percent?: number;
  error?: string;
};
type Draft = { files: DraftFile[]; error?: string };

/**
 * How a draft file reads after its upload stopped. Leaving the app or the chat only pauses it: the file waits
 * and uploads again once the chat is open in the foreground. Any other stop is a failure the person retries.
 */
export function uploadFailure(error: unknown, paused: boolean, maxBytes: number): Partial<DraftFile> {
  if (paused) return { state: "waiting", percent: undefined, error: undefined };
  return { state: "failed", error: chatUploadError(error instanceof HostResponseError ? error.code : undefined, maxBytes) };
}
const empty: Draft = { files: [] };

export function createMobileAttachmentDrafts() {
  const drafts = new Map<string, Draft>();
  const sent = new Map<string, { messageId: string; artifactIds: string[] }>();
  const listeners = new Set<() => void>();
  function read(id: string) { return drafts.get(id) ?? empty; }
  function write(id: string, draft: Draft) {
    if (draft.files.length || draft.error) drafts.set(id, draft);
    else drafts.delete(id);
    for (const listener of listeners) listener();
  }
  function forget(threadId: string, artifactIds: string[]) {
    const draft = read(threadId);
    write(threadId, { files: draft.files.filter((file) => !file.artifactId || !artifactIds.includes(file.artifactId)) });
  }
  function admitted(threadId: string, messageId: string) {
    const submission = sent.get(threadId);
    if (submission?.messageId === messageId) {
      sent.delete(threadId);
      forget(threadId, submission.artifactIds);
    }
  }
  return {
    read, write,
    update(threadId: string, id: string, fields: Partial<DraftFile>) {
      const draft = read(threadId);
      if (draft.files.some((file) => file.id === id)) {
        write(threadId, { ...draft, files: draft.files.map((file) => file.id === id ? { ...file, ...fields } : file) });
      }
    },
    sending(threadId: string, messageId: string, artifactIds: string[]) {
      sent.set(threadId, { messageId, artifactIds });
    },
    admitted,
    missing(threadId: string, messageId: string) {
      const submission = sent.get(threadId);
      if (submission?.messageId !== messageId) return;
      sent.delete(threadId);
      const draft = read(threadId);
      write(threadId, { ...draft, files: draft.files.map((file) => file.artifactId && submission.artifactIds.includes(file.artifactId)
        ? { ...file, state: "failed", artifactId: undefined, error: "The host could not find this upload. Retry the file or remove it." } : file) });
    },
    reconcile(threadId: string, messages: readonly { id: string }[]) {
      const submission = sent.get(threadId);
      if (submission && messages.some(({ id }) => id === submission.messageId)) admitted(threadId, submission.messageId);
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
