import { WORKSPACE_PREVIEW_MAX_BYTES, type ComputerMaintenance, type ComputerPanelStatus } from "@ownbot/contracts";
import { useState } from "react";
import { useComputerMaintenance, useWorkspaceFiles, useWorkspaceRevisions, workspacePreviewPath } from "../../lib/panel/computer-owner";
import { FilePreview } from "../files/file-preview";
import { Button } from "../ui/button";

export function ComputerMaintenancePanel({ botId, status }: { botId: string; status: ComputerPanelStatus["state"] }) {
  const [open, setOpen] = useState(false);
  return <details className="rounded-lg border border-border p-3 text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">Workspace backups and maintenance</summary>
    {open && <MaintenanceControls botId={botId} status={status} />}
  </details>;
}

function MaintenanceControls({ botId, status }: { botId: string; status: ComputerPanelStatus["state"] }) {
  const root = useWorkspaceFiles(botId, ".", status === "off");
  const { revisions, revisionsHidden } = useWorkspaceRevisions(botId);
  const [revision, setRevision] = useState("");
  const [confirm, setConfirm] = useState<ComputerMaintenance | null>(null);
  const { action, errorCode } = useComputerMaintenance(botId, () => setConfirm(null));
  const offline = status === "off" || status === "suspended" || status === "error";
  const confirmedWorkspace = status !== "off" || root.isSuccess || Boolean(revisions.data?.length);
  const ready = (offline || status === "running") && confirmedWorkspace && revisions.isSuccess && !action.isPending;
  const selected = revisions.data?.find(({ id }) => id === revision)?.id ?? revisions.data?.[0]?.id;
  return <div className="mt-3 space-y-3">
    {revisions.isPending && <p role="status" className="text-muted-foreground">Loading backups…</p>}
    {revisions.isError && !revisionsHidden && <p role="alert">Workspace backups are unavailable.</p>}
    {revisions.data?.length === 0 && <p className="text-muted-foreground">No saved workspace revisions.</p>}
    {!!revisions.data?.length && <label className="flex flex-wrap items-center gap-2">
      Saved revision
      <select className="rounded border border-border bg-background p-1" value={selected} onChange={(event) => setRevision(event.target.value)} disabled={action.isPending}>
        {revisions.data.map(({ id, savedAt }) => <option key={id} value={id}>{new Date(savedAt).toLocaleString()}</option>)}
      </select>
    </label>}
    {!revisionsHidden && <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={!ready || !selected} onClick={() => { action.reset(); setConfirm({ action: "recover", revision: selected }); }}>Recover</Button>
      <Button size="sm" variant="outline" disabled={!ready} onClick={() => { action.reset(); setConfirm({ action: "reset" }); }}>Reset</Button>
      <Button size="sm" variant="outline" disabled={!ready} onClick={() => { action.reset(); setConfirm({ action: "update" }); }}>Update</Button>
    </div>}
    {confirm && <div className="space-y-2 rounded border border-border p-2">
      <p>{confirm.action === "recover" ? "Save the current workspace and restart with the selected revision?"
        : confirm.action === "reset" ? "Save the current workspace and restart with an empty workspace?"
          : "Save the current workspace and rebuild with the configured computer image?"}</p>
      <div className="flex gap-2">
        <Button size="sm" disabled={action.isPending} onClick={() => action.mutate(confirm)}>Confirm</Button>
        <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => setConfirm(null)}>Cancel</Button>
      </div>
    </div>}
    {action.isPending && <p role="status">Maintaining the computer…</p>}
    {action.isError && <p role="alert">{errorCode === "busy" ? "Release screen control, close the terminal, and let active computer work finish before retrying."
      : errorCode === "backup_failed" ? "The workspace backup could not be saved."
        : errorCode === "too_large" ? "The workspace exceeds the backup size limit."
        : errorCode === "not_found" ? "This workspace or saved revision is unavailable." : "Computer maintenance could not finish."}</p>}
    {offline && confirmedWorkspace && <OfflineWorkspace botId={botId} />}
  </div>;
}

function OfflineWorkspace({ botId }: { botId: string }) {
  const [folder, setFolder] = useState<string[]>([]);
  const files = useWorkspaceFiles(botId, folder.join("/") || ".");
  return <div className="space-y-2 border-t border-border pt-2">
    <div className="flex items-center gap-2">
      {folder.length > 0 && <Button size="sm" variant="outline" onClick={() => setFolder(folder.slice(0, -1))}>Up</Button>}
      <span className="break-all" dir="ltr">/workspace{folder.length ? `/${folder.join("/")}` : ""}</span>
    </div>
    {files.isPending && <p role="status">Loading saved files…</p>}
    {files.isError && <p role="alert">This workspace folder is unavailable.</p>}
    {files.data?.entries.length === 0 && <p>This folder is empty.</p>}
    <ul className="divide-y divide-border">
      {files.data?.entries.map(({ path, type, size }) => <li key={path} className="break-all py-1.5">
        {type === "directory" ? <button type="button" className="hover:underline" onClick={() => setFolder([...folder, path])}>{path}/</button>
          : type === "file" && (size ?? 0) <= WORKSPACE_PREVIEW_MAX_BYTES ? <FilePreview className="break-all text-left hover:underline" file={{
            name: path, sizeBytes: size, previewPath: workspacePreviewPath(botId, [...folder, path].join("/")), downloadHref: undefined,
          }}>{path}</FilePreview> : path}
      </li>)}
    </ul>
    {files.data?.truncated && <p role="status">Showing the first {files.data.entries.length} entries.</p>}
  </div>;
}
