import { useCallback, useRef, useState, type ReactNode } from "react";
import { IconFile, IconX } from "@tabler/icons-react";
import type { PanelFileTab } from "../../lib/panel/side-panel-state";
import { cn } from "../../lib/utils";
import { PANEL_MIN_CHAT_WIDTH, PanelResizeHandle, usePanelWidth } from "../panel/panel-resize-handle";
import { IconButton } from "../ui/icon-button";
import { FilePreviewContent } from "./file-preview";

/** Files opened as tabs beside a page; `active` null shows the page's own tab. */
export function useFileTabs(onOpen: () => void) {
  const [files, setFiles] = useState<PanelFileTab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const openFile = useCallback((file: PanelFileTab) => {
    setFiles((current) => current.some(({ artifactId }) => artifactId === file.artifactId) ? current : [...current, file]);
    setActive(file.artifactId);
    onOpen();
  }, [onOpen]);
  const close = (id: string) => {
    const index = files.findIndex(({ artifactId }) => artifactId === id);
    const rest = files.filter(({ artifactId }) => artifactId !== id);
    setFiles(rest);
    if (active === id) setActive(rest[Math.max(0, index - 1)]?.artifactId ?? null);
    return rest;
  };
  const reset = useCallback(() => {
    setFiles([]);
    setActive(null);
  }, []);
  return { files, active, setActive, openFile, close, reset };
}

/**
 * A resizable side panel with a tab per open file and, when `home` is given, a first tab for the page's own content.
 * Narrow screens render only the content, for a sheet to hold.
 */
export function FileTabsPanel({ tabs, label, home, wide, onClose }: {
  tabs: ReturnType<typeof useFileTabs>;
  label: string;
  home?: { label: string; content: ReactNode };
  wide: boolean;
  onClose(): void;
}) {
  const { files, active, setActive, close } = tabs;
  const file = files.find(({ artifactId }) => artifactId === active) ?? null;
  const aside = useRef<HTMLElement>(null);
  const [width, setWidth] = usePanelWidth();
  const tab = (selected: boolean) => cn("flex min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm hover:bg-muted",
    selected && "bg-muted font-medium");

  const content = <>
    <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
      <div role="tablist" aria-label={`${label} tabs`} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {home && <button type="button" role="tab" aria-selected={!file} className={tab(!file)} onClick={() => setActive(null)}>{home.label}</button>}
        {files.map((item) => <span key={item.artifactId} className={tab(item.artifactId === active)}>
          <button type="button" role="tab" aria-selected={item.artifactId === active} className="flex min-w-0 items-center gap-1.5"
            onClick={() => setActive(item.artifactId)}>
            <IconFile className="size-4 shrink-0" aria-hidden /><span className="max-w-40 truncate">{item.name}</span>
          </button>
          <button type="button" aria-label={`Close ${item.name}`} className="rounded p-0.5 hover:bg-background"
            onClick={() => { if (!close(item.artifactId).length && !home) onClose(); }}>
            <IconX className="size-3.5" aria-hidden />
          </button>
        </span>)}
      </div>
      <IconButton label="Close panel" icon={<IconX />} onClick={onClose} />
    </div>
    {file ? <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <FilePreviewContent key={file.artifactId} file={file} inPanel />
    </div> : <div className="min-h-0 flex-1 overflow-y-auto p-4">{home?.content}</div>}
  </>;

  if (!wide) return <div className="flex h-full min-h-0 flex-col">{content}</div>;
  return <aside ref={aside} aria-label={label} className="relative flex min-h-0 w-[min(38vw,32rem)] min-w-80 shrink-0 flex-col border-l border-border"
    style={{ maxWidth: `calc(100% - ${PANEL_MIN_CHAT_WIDTH}px)`, ...(width ? { width } : {}) }}>
    <PanelResizeHandle panel={aside} onWidth={setWidth} />
    {content}
  </aside>;
}
