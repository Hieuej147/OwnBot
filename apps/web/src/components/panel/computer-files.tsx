import { WORKSPACE_PREVIEW_MAX_BYTES, OwnerUploadPathSchema, type ScreenSession } from "@ownbot/contracts";
import { IconArrowUp, IconFile, IconFolder, IconUpload } from "@tabler/icons-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { fileSize } from "../../lib/files/preview";
import { uploadWorkspaceFile, useWorkspaceFiles, workspaceDownloadHref, workspacePreviewPath, workspaceUploadError } from "../../lib/panel/computer-owner";
import { FilePreview } from "../files/file-preview";
import { Button } from "../ui/button";

export function ComputerFiles({ botId, control, previewContainer }: {
  botId: string;
  control?: ScreenSession;
  previewContainer?: RefObject<HTMLDialogElement | null>;
}) {
  const [folder, setFolder] = useState<string[]>([]);
  const path = folder.join("/") || ".";
  const files = useWorkspaceFiles(botId, path);
  const picker = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<number>();
  const uploading = progress !== undefined;
  const [uploadError, setUploadError] = useState<string>();
  const canUpload = control !== undefined;
  useEffect(() => () => { transfer.current?.abort(); }, [botId, canUpload]);

  async function upload(file: File) {
    if (!control || (transfer.current && !transfer.current.signal.aborted)) return;
    const destination = [...folder, file.name].join("/");
    if (!OwnerUploadPathSchema.safeParse(destination).success) { setUploadError("This file name is invalid."); return; }
    const abort = new AbortController();
    transfer.current = abort;
    setProgress(0);
    setUploadError(undefined);
    try {
      await uploadWorkspaceFile(botId, destination, control, file, abort.signal, setProgress);
      if (!abort.signal.aborted) await files.refetch();
    } catch (error) {
      if (!abort.signal.aborted) setUploadError(workspaceUploadError(error));
    } finally {
      if (transfer.current === abort) {
        transfer.current = null;
        setProgress(undefined);
      }
    }
  }
  return <>
    <div className="flex items-center gap-2">
      {folder.length > 0 && <Button size="sm" variant="outline" disabled={uploading} onClick={() => setFolder(folder.slice(0, -1))}>
        <IconArrowUp /> Up
      </Button>}
      <span className="min-w-0 break-all text-sm" dir="ltr">/workspace{folder.length ? `/${path}` : ""}</span>
      {canUpload && <>
        <input ref={picker} type="file" className="hidden" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void upload(file);
        }} />
        <Button size="sm" variant="outline" className="ml-auto" disabled={uploading} onClick={() => picker.current?.click()}>
          <IconUpload /> {uploading ? `Uploading ${progress}%` : "Upload file"}
        </Button>
        {uploading && <Button size="sm" variant="outline" onClick={() => transfer.current?.abort()}>Cancel</Button>}
      </>}
    </div>
    {uploadError && <p role="alert" className="text-sm">{uploadError}</p>}
    {files.isPending && <p role="status" className="text-sm text-muted-foreground">Loading files…</p>}
    {files.isError && <div role="alert" className="flex items-center gap-2 text-sm">
      <span>Could not list this folder.</span>
      <Button size="sm" variant="outline" onClick={() => void files.refetch()}>Try again</Button>
    </div>}
    {files.data?.entries.length === 0 && <p className="text-sm text-muted-foreground">This folder is empty.</p>}
    <ul className="divide-y divide-border">
      {files.data?.entries.map((entry) => {
        const relative = [...folder, entry.path].join("/");
        const overLimit = (entry.size ?? 0) > WORKSPACE_PREVIEW_MAX_BYTES;
        return <li key={entry.path} className="py-2 text-sm">
          {entry.type === "directory"
            ? <button type="button" className="flex w-full items-center gap-2 text-left hover:underline" disabled={uploading} onClick={() => setFolder([...folder, entry.path])}>
              <IconFolder size={16} className="shrink-0" /><span className="break-all">{entry.path}</span>
            </button>
            : entry.type === "file" ? <FilePreview portalContainer={previewContainer}
              file={{ name: entry.path, sizeBytes: entry.size,
                previewPath: overLimit ? undefined : workspacePreviewPath(botId, relative),
                downloadHref: workspaceDownloadHref(botId, relative) }}
              className="flex w-full items-center gap-2 text-left hover:underline">
              <IconFile size={16} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 break-all">{entry.path}</span>
              {entry.size !== undefined && <span className="shrink-0 text-xs text-muted-foreground">
                {fileSize(entry.size)}
              </span>}
            </FilePreview> : <span className="break-all">{entry.path}</span>}
        </li>;
      })}
    </ul>
    {files.data?.truncated && <p role="status" className="text-sm text-muted-foreground">Showing the first {files.data.entries.length} entries.</p>}
  </>;
}
