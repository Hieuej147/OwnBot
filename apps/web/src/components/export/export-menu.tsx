import { useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { IconDownload } from "@tabler/icons-react";
import { fetchThreadExport, type ExportFormat } from "../../api/export";
import { saveFile } from "../../lib/save-file";
import { IconButton } from "../ui/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

const FORMATS: { format: ExportFormat; label: string }[] = [
  { format: "json", label: "Export as JSON" },
  { format: "md", label: "Export as Markdown" },
];

/** Download the open chat as JSON or Markdown, through the API. */
export default function ExportMenu() {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const running = useAuiState((state) => state.thread.isRunning);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  // A new chat has no thread on the server until its first message.
  if (!threadId) return null;

  async function download(format: ExportFormat): Promise<void> {
    if (!threadId) return;
    setBusy(true);
    setFailed(false);
    try {
      const { blob, filename } = await fetchThreadExport(threadId, format);
      saveFile(blob, filename);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {failed && (
        <span role="alert" className="text-xs font-medium">
          Export failed.
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger render={<IconButton label="Export chat" icon={<IconDownload />} disabled={busy || running} />} />
        <DropdownMenuContent>
          {FORMATS.map(({ format, label }) => (
            <DropdownMenuItem key={format} onClick={() => void download(format)}>
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
