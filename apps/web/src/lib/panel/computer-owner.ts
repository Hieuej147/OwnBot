import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { ComputerMaintenance } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
import { getComputerActivity, listWorkspaceFiles, listWorkspaceRevisions, postComputerMaintenance } from "../../api/sandbox-owner";
import { computerStatusKey } from "./computer-queries";

export { openTerminal, uploadWorkspaceFile, workspaceDownloadHref, workspacePreviewPath } from "../../api/sandbox-owner";
export { captureScreenshot } from "../../api/sandbox-screen";

const workspaceRevisionsKey = (botId: string) => ["workspace-revisions", botId] as const;

export function useWorkspaceFiles(botId: string, path: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.workspaceFiles(botId, path),
    queryFn: ({ signal }) => listWorkspaceFiles(botId, path, signal),
    enabled,
    gcTime: 0,
  });
}

export function workspaceUploadError(error: unknown) {
  return error instanceof ApiError && error.status === 507
    ? "There is insufficient workspace storage for this file."
    : error instanceof ApiError && error.status === 413 ? "The file exceeds the upload limit for this account."
    : "Could not upload the file. Check that you still have control and the name is available.";
}

export function useComputerActivity(botId: string) {
  return useQuery({
    queryKey: queryKeys.computerActivity(botId),
    queryFn: ({ signal }) => getComputerActivity(botId, signal),
    gcTime: 0,
    retry: false,
  });
}

export function useWorkspaceRevisions(botId: string) {
  const revisions = useQuery({
    queryKey: workspaceRevisionsKey(botId),
    queryFn: ({ signal }) => listWorkspaceRevisions(botId, signal),
    retry: false,
  });
  const revisionsHidden = revisions.error instanceof ApiError && revisions.error.status === 404;
  return { revisions, revisionsHidden };
}

export function useComputerMaintenance(botId: string, onSuccess: () => void) {
  const client = useQueryClient();
  const queryKey = computerStatusKey(botId);
  const action = useMutation({
    mutationFn: (operation: ComputerMaintenance) => postComputerMaintenance(botId, operation),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, result);
      onSuccess();
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey });
      void client.invalidateQueries({ queryKey: workspaceRevisionsKey(botId) });
      void client.invalidateQueries({ queryKey: queryKeys.workspaceFiles(botId, ".").slice(0, -1) });
    },
  });
  const errorCode = action.error instanceof ApiError ? (action.error.body as { error?: string } | null)?.error : undefined;
  return { action, errorCode };
}
