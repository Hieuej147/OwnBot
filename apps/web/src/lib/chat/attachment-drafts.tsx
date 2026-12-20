import { useQuery } from "@tanstack/react-query";
import { ATTACHMENTS_MAX_COUNT, ARTIFACT_INLINE_MAX_BYTES, isArtifactImage, type Attachment } from "@ownbot/contracts";
import { chatUploadError, chatUploadSendStatus, checkChatUpload } from "@ownbot/client-core";
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { getChatUploadConfig, discardChatUpload, uploadChatFile } from "../../api/chat-uploads";
import { ApiError } from "../../api/client";

type DraftFile = Omit<Attachment, "artifactId"> & {
  id: string;
  file: File;
  preview?: string;
  artifactId?: string;
  state: "pending" | "failed" | "ready";
  percent?: number;
  error?: string;
};
type Draft = { files: DraftFile[]; error?: string };
const empty: Draft = { files: [] };

function createDrafts() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const previews = new Set<string>();
  const transfers = new Map<string, AbortController>();
  const pending: (() => Promise<void>)[] = [];
  let active = 0;

  function read(key: string) { return drafts.get(key) ?? empty; }
  function write(key: string, draft: Draft) {
    if (draft.files.length || draft.error) drafts.set(key, draft);
    else drafts.delete(key);
    for (const listener of listeners) listener();
  }
  function update(key: string, id: string, fields: Partial<DraftFile>) {
    const draft = read(key);
    if (draft.files.some((entry) => entry.id === id)) {
      write(key, { ...draft, files: draft.files.map((entry) => entry.id === id ? { ...entry, ...fields } : entry) });
    }
  }
  function pump() {
    while (active < 3 && pending.length) {
      active++;
      void pending.shift()!().finally(() => { active--; pump(); });
    }
  }
  function start(key: string, botId: string, entry: DraftFile, maxBytes: number) {
    if (transfers.has(entry.id)) return;
    const controller = new AbortController();
    transfers.set(entry.id, controller);
    update(key, entry.id, { state: "pending", percent: undefined, error: undefined });
    pending.push(async () => {
      try {
        controller.signal.throwIfAborted();
        const artifact = await uploadChatFile(botId, entry.id, entry.file, entry.mediaType, controller.signal,
          (percent) => update(key, entry.id, { percent }));
        if (controller.signal.aborted) void discardChatUpload(botId, entry.id).catch(() => {});
        else update(key, entry.id, { ...artifact, state: "ready" });
      } catch (error) {
        if (!controller.signal.aborted) {
          const code = error instanceof ApiError ? (error.body as { error?: unknown } | null)?.error : undefined;
          update(key, entry.id, { state: "failed", error: chatUploadError(code, maxBytes) });
        }
      } finally {
        transfers.delete(entry.id);
      }
    });
    pump();
  }
  function release(files: readonly DraftFile[]) {
    for (const { preview } of files) if (preview && previews.delete(preview)) URL.revokeObjectURL(preview);
  }
  return {
    read, write, start, release,
    preview(file: File) {
      const url = URL.createObjectURL(file);
      previews.add(url);
      return url;
    },
    abort: (id: string) => transfers.get(id)?.abort(),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    clear() {
      drafts.clear();
      for (const transfer of transfers.values()) transfer.abort();
      pending.length = 0;
      transfers.clear();
      for (const preview of previews) URL.revokeObjectURL(preview);
      previews.clear();
    },
  };
}

const DraftsContext = createContext<ReturnType<typeof createDrafts> | null>(null);
export const AttachmentDraftKey = createContext<string | undefined>(undefined);

export function AttachmentDraftsProvider({ children }: { children: ReactNode }) {
  const [drafts] = useState(createDrafts);
  useEffect(() => () => drafts.clear(), [drafts]);
  return <DraftsContext.Provider value={drafts}>{children}</DraftsContext.Provider>;
}

export function useAttachmentDraft(botId: string | undefined, threadId: string | undefined) {
  const drafts = useContext(DraftsContext);
  const sessionKey = useContext(AttachmentDraftKey);
  const key = `${botId ?? ""}:${sessionKey ?? threadId ?? "new"}`;
  const draft = useSyncExternalStore(drafts?.subscribe ?? (() => () => {}), () => drafts?.read(key) ?? empty);
  const config = useQuery({ queryKey: ["chat-upload-config"], queryFn: ({ signal }) => getChatUploadConfig(signal),
    enabled: Boolean(drafts && botId), retry: false, staleTime: 60_000 });
  const maxBytes = config.data?.maxBytes ?? 0;
  const blocked = draft.files.length > ATTACHMENTS_MAX_COUNT ? "Keep at most 10 files per message."
    : chatUploadSendStatus(draft.files.map(({ state }) => state));

  return {
    ...draft,
    enabled: Boolean(botId && maxBytes > 0),
    blocked,
    add(files: readonly File[]) {
      if (!drafts || !botId || !maxBytes) return;
      const current = drafts.read(key);
      const next: DraftFile[] = [];
      const errors: string[] = [];
      for (const file of files) {
        if (current.files.length + next.length >= ATTACHMENTS_MAX_COUNT) {
          errors.push("You can attach up to 10 files per message.");
          break;
        }
        const result = checkChatUpload(file.name, file.size, maxBytes);
        if ("error" in result) { errors.push(`${file.name}: ${result.error}`); continue; }
        next.push({ ...result.file, id: crypto.randomUUID(), file, state: "pending",
          preview: file.size <= ARTIFACT_INLINE_MAX_BYTES && isArtifactImage(result.file.mediaType) ? drafts.preview(file) : undefined });
      }
      drafts.write(key, { files: [...current.files, ...next], error: errors.join(" ") || undefined });
      for (const entry of next) drafts.start(key, botId, entry, maxBytes);
    },
    retry(id: string) {
      if (!drafts || !botId || !maxBytes) return;
      const entry = drafts.read(key).files.find((file) => file.id === id);
      if (entry?.state === "failed") drafts.start(key, botId, entry, maxBytes);
    },
    remove(id: string) {
      if (!drafts || !botId) return;
      const current = drafts.read(key);
      drafts.abort(id);
      drafts.release(current.files.filter((entry) => entry.id === id));
      drafts.write(key, { files: current.files.filter((entry) => entry.id !== id) });
      void discardChatUpload(botId, id).catch(() => {});
    },
    take() {
      const files = drafts?.read(key).files ?? [];
      if (files.length) drafts?.write(key, empty);
      return files;
    },
    restore(files: readonly DraftFile[], missing = false) {
      if (!drafts || !files.length) return;
      const restored = missing ? files.map((file) => ({ ...file, artifactId: undefined, state: "failed" as const,
        error: "The host could not find this upload. Retry the file or remove it." })) : files;
      drafts.write(key, { files: [...restored, ...drafts.read(key).files] });
    },
    release: (files: readonly DraftFile[]) => drafts?.release(files),
  };
}
