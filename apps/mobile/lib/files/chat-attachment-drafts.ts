import { useQuery } from "@tanstack/react-query";
import { ATTACHMENTS_MAX_COUNT } from "@ownbot/contracts";
import { chatUploadError, chatUploadSendStatus, checkChatUpload } from "@ownbot/client-core";
import { uuid } from "expo";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { foregroundRequest } from "../api/host";
import { HostResponseError } from "../api/json";
import { useSession } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { discardChatUpload, pickChatFiles, readChatUploadConfig, uploadChatFile, type FileSource } from "./chat-uploads";
import type { DraftFile } from "./chat-upload-store";

export function useMobileAttachmentDraft(threadId: string, botId: string, foreground?: AbortSignal) {
  const { request } = useSession();
  const { attachmentDrafts: drafts, lifetime } = useSessionServices();
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(threadId));
  const config = useQuery({ queryKey: ["mobile", "chat-upload-config"], enabled: Boolean(foreground && !foreground.aborted), staleTime: 60_000,
    queryFn: ({ signal }) => readChatUploadConfig(foregroundRequest(request, foreground!), signal) });
  const maxBytes = config.data?.maxBytes ?? 0;
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const transfer = useRef<{ id: string; controller: AbortController } | null>(null);
  const scope = useRef<AbortSignal | undefined>(undefined);

  useEffect(() => {
    if (!foreground || foreground.aborted) return;
    const controller = new AbortController();
    scope.current = AbortSignal.any([foreground, controller.signal, lifetime]);
    return () => {
      controller.abort();
      scope.current = undefined;
    };
  }, [foreground, lifetime, threadId]);

  useEffect(() => {
    const active = scope.current;
    if (!active || active.aborted || transfer.current || !maxBytes) return;
    const entry = draft.files.find(({ state }) => state === "waiting");
    if (!entry) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([active, controller.signal]);
    transfer.current = { id: entry.id, controller };
    drafts.update(threadId, entry.id, { state: "pending" });
    void uploadChatFile(request, botId, entry.id, entry, signal,
      (percent) => drafts.update(threadId, entry.id, { percent })).then(
      (artifact) => {
        if (transfer.current?.controller === controller) transfer.current = null;
        drafts.update(threadId, entry.id, { ...artifact, state: "ready" });
        if (controller.signal.aborted && !active.aborted) {
          void discardChatUpload(request, botId, entry.id, active).catch(() => {});
        }
      },
      (error: unknown) => {
        if (transfer.current?.controller === controller) transfer.current = null;
        const message = active.aborted ? "Upload paused. Retry when you’re ready."
          : chatUploadError(error instanceof HostResponseError ? error.code : undefined, maxBytes);
        drafts.update(threadId, entry.id, { state: "failed", error: message });
        if (controller.signal.aborted && !active.aborted) {
          void discardChatUpload(request, botId, entry.id, active).catch(() => {});
        }
      },
    );
  }, [draft.files, drafts, foreground, maxBytes, request, threadId, botId]);

  return {
    ...draft,
    enabled: maxBytes > 0,
    picking,
    blocked: picking ? "Finish choosing files before sending." :
      chatUploadSendStatus(draft.files.map(({ state }) => state === "waiting" ? "pending" : state)),
    async pick(source: FileSource) {
      if (!maxBytes || pickingRef.current || !scope.current || scope.current.aborted) return;
      pickingRef.current = true;
      setPicking(true);
      try {
        const files = await pickChatFiles(source);
        if (lifetime.aborted || !files.length) return;
        const current = drafts.read(threadId);
        const selected: DraftFile[] = [];
        const errors: string[] = [];
        for (const file of files) {
          if (current.files.length + selected.length >= ATTACHMENTS_MAX_COUNT) {
            errors.push("You can attach up to 10 files per message.");
            break;
          }
          const result = checkChatUpload(file.name, file.sizeBytes, maxBytes);
          if ("error" in result) { errors.push(`${file.name}: ${result.error}`); continue; }
          selected.push({ ...file, ...result.file, id: uuid.v4(), state: "waiting" });
        }
        drafts.write(threadId, { files: [...current.files, ...selected], error: errors.join(" ") || undefined });
      } catch (error) {
        if (!lifetime.aborted) drafts.write(threadId, { ...drafts.read(threadId),
          error: error instanceof Error && error.message === "Allow camera access to take a photo."
            ? error.message : "Could not open the file picker. Try again." });
      } finally {
        pickingRef.current = false;
        setPicking(false);
      }
    },
    retry(id: string) { drafts.update(threadId, id, { state: "waiting", percent: undefined, error: undefined }); },
    remove(id: string) {
      const active = scope.current;
      const running = transfer.current?.id === id;
      if (running) {
        transfer.current?.controller.abort();
        transfer.current = null;
      }
      drafts.write(threadId, { files: drafts.read(threadId).files.filter((file) => file.id !== id) });
      if (!running && active && !active.aborted) void discardChatUpload(request, botId, id, active).catch(() => {});
    },
  };
}
