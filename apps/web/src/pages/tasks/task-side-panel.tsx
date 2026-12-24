import { useCallback, useRef, useState } from "react";
import { IconFile, IconX } from "@tabler/icons-react";
import type { TaskDetail } from "@ownbot/contracts";
import { FilePreviewContent } from "../../components/files/file-preview";
import { PANEL_MIN_CHAT_WIDTH, PanelResizeHandle, usePanelWidth } from "../../components/panel/panel-resize-handle";
import { IconButton } from "../../components/ui/icon-button";
import type { PanelFileTab } from "../../lib/panel/side-panel-state";
import { cn } from "../../lib/utils";
import { TaskDetails } from "./task-details";

/** The task's side panel: its details, and the files opened from the task, as tabs. */
export function useTaskSidePanel(setOpen: (open: boolean) => void) {
  const [files, setFiles] = useState<PanelFileTab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const openFile = useCallback((file: PanelFileTab) => {
    setFiles((current) => current.some(({ artifactId }) => artifactId === file.artifactId) ? current : [...current, file]);
    setActive(file.artifactId);
    setOpen(true);
  }, [setOpen]);
  return { files, setFiles, active, setActive, openFile };
}

export function TaskSidePanel({ detail, panel, wide, onClose }: {
  detail: TaskDetail;
  panel: ReturnType<typeof useTaskSidePanel>;
  wide: boolean;
  onClose(): void;
}) {
  const { files, setFiles, active, setActive } = panel;
  const file = files.find(({ artifactId }) => artifactId === active) ?? null;
  const aside = useRef<HTMLElement>(null);
  const [width, setWidth] = usePanelWidth();
  const close = (id: string) => {
    const index = files.findIndex(({ artifactId }) => artifactId === id);
    const rest = files.filter(({ artifactId }) => artifactId !== id);
    setFiles(rest);
    if (active === id) setActive(rest[Math.max(0, index - 1)]?.artifactId ?? null);
  };
  const tab = (selected: boolean) => cn("flex min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm hover:bg-muted",
    selected && "bg-muted font-medium");

  const content = <>
    <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
      <div role="tablist" aria-label="Task panel tabs" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        <button type="button" role="tab" aria-selected={!file} className={tab(!file)} onClick={() => setActive(null)}>Task details</button>
        {files.map((item) => <span key={item.artifactId} className={tab(item.artifactId === active)}>
          <button type="button" role="tab" aria-selected={item.artifactId === active} className="flex min-w-0 items-center gap-1.5"
            onClick={() => setActive(item.artifactId)}>
            <IconFile className="size-4 shrink-0" aria-hidden /><span className="max-w-40 truncate">{item.name}</span>
          </button>
          <button type="button" aria-label={`Close ${item.name}`} className="rounded p-0.5 hover:bg-background" onClick={() => close(item.artifactId)}>
            <IconX className="size-3.5" aria-hidden />
          </button>
        </span>)}
      </div>
      <IconButton label="Close panel" icon={<IconX />} onClick={onClose} />
    </div>
    {file ? <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <FilePreviewContent key={file.artifactId} file={file} inPanel />
    </div> : <div className="min-h-0 flex-1 overflow-y-auto p-4"><TaskDetails {...detail} /></div>}
  </>;

  if (!wide) return <div className="flex h-full min-h-0 flex-col">{content}</div>;
  return <aside ref={aside} aria-label="Task details" className={cn("task-panel relative flex min-h-0 shrink-0 flex-col border-l border-border",
    file ? "w-[min(38vw,32rem)] min-w-80" : "w-88")}
    style={file ? { maxWidth: `calc(100% - ${PANEL_MIN_CHAT_WIDTH}px)`, ...(width ? { width } : {}) } : undefined}>
    {file && <PanelResizeHandle panel={aside} onWidth={setWidth} />}
    {content}
  </aside>;
}
