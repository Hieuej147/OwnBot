// The file library follows Rakazo's artifacts page (apps/web/src/pages/space/Artifacts.tsx), Apache-2.0:
// server pages filtered by bot and maker, with search and type filters over the loaded pages.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconFile, IconLayoutGrid, IconList, IconMenu2, IconSearch } from "@tabler/icons-react";
import { ARTIFACT_INLINE_MAX_BYTES, isArtifactImage, type LibraryFile } from "@ownbot/contracts";
import { chatPath, groupPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import { FileTabsPanel, useFileTabs } from "../../components/files/file-tabs-panel";
import { Button } from "../../components/ui/button";
import { IconButton } from "../../components/ui/icon-button";
import { Sheet, SheetContent } from "../../components/ui/sheet";
import { useMediaQuery } from "../../hooks/use-media-query";
import type { PanelFileTab } from "../../lib/panel/side-panel-state";
import { artifactContentUrl, artifactPreviewPath } from "../../lib/chat/artifacts";
import { FILE_KIND_LABELS, FILE_KINDS, fileKind, matchesFileSearch, type FileKind } from "../../lib/files/library";
import { fileSize } from "../../lib/files/preview";
import { useFileLibrary } from "../../lib/files/queries";
import { formatRelativeTime } from "../../lib/time/relative-time";
import { cn } from "../../lib/utils";

type ViewMode = "grid" | "list";
const VIEW_KEY = "ownbot:file-library-view";

function readView(): ViewMode {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

export default function FilesPage() {
  const { bots = [], openSidebar } = useAppFrame();
  const [botId, setBotId] = useState("");
  const [madeByBots, setMadeByBots] = useState(false);
  const [kind, setKind] = useState<FileKind | null>(null);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<ViewMode>(readView);
  const wide = useMediaQuery("(min-width: 1024px)");
  const [panelOpen, setPanelOpen] = useState(false);
  const tabs = useFileTabs(useCallback(() => setPanelOpen(true), []));
  const closePanel = () => {
    setPanelOpen(false);
    tabs.reset();
  };
  const library = useFileLibrary({ ...(botId ? { botId } : {}), madeByBots });
  const files = useMemo(() => library.data?.pages.flatMap((page) => page.files) ?? null, [library.data]);
  const shown = useMemo(() => files?.filter((file) => (!kind || fileKind(file) === kind) && matchesFileSearch(file, search)) ?? null,
    [files, kind, search]);
  const botNames = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  const filtering = kind !== null || search.trim() !== "";

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* Storage may be disabled. */
    }
  }, [view]);

  // Type and search filters only see loaded pages, so keep loading while nothing matches.
  const fetched = useRef<string | null>(null);
  const nextCursor = library.data?.pages.at(-1)?.nextCursor ?? null;
  useEffect(() => {
    if (!filtering || !nextCursor || library.isFetchingNextPage || shown?.length || fetched.current === nextCursor) return;
    fetched.current = nextCursor;
    void library.fetchNextPage();
  }, [filtering, nextCursor, library, shown]);

  return <div className="flex min-h-0 min-w-0 flex-1"><main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border px-4">
      {openSidebar && <IconButton label="Open navigation" icon={<IconMenu2 />} onClick={openSidebar} />}
      <h1 className="flex-1 font-semibold">Files</h1>
      <IconButton label={view === "grid" ? "Show as list" : "Show as grid"} icon={view === "grid" ? <IconList /> : <IconLayoutGrid />}
        onClick={() => setView(view === "grid" ? "list" : "grid")} />
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-5xl gap-4 px-4 pt-5 pb-24 md:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input px-2 text-muted-foreground">
            <IconSearch className="size-4 shrink-0" aria-hidden />
            <input aria-label="Search files" placeholder="Search by name" className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none"
              value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
          <select aria-label="Bot" className="h-8 rounded-md border border-input bg-background px-2 text-sm" value={botId}
            onChange={(event) => setBotId(event.target.value)}>
            <option value="">All bots</option>
            {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={madeByBots} onChange={(event) => setMadeByBots(event.target.checked)} />
            Made by bots
          </label>
        </div>
        <nav aria-label="File types" className="flex flex-wrap gap-1">
          <Button size="sm" variant={kind === null ? "secondary" : "ghost"} aria-pressed={kind === null} onClick={() => setKind(null)}>All</Button>
          {FILE_KINDS.map((value) => <Button key={value} size="sm" variant={kind === value ? "secondary" : "ghost"} aria-pressed={kind === value}
            onClick={() => setKind(kind === value ? null : value)}>{FILE_KIND_LABELS[value]}</Button>)}
        </nav>
        {library.isError && !files ? <p role="alert" className="text-sm">
          Could not load files. <Button size="sm" variant="outline" onClick={() => void library.refetch()}>Retry</Button>
        </p> : shown === null ? <p role="status" className="text-sm text-muted-foreground">Loading files…</p>
          : shown.length === 0 && !library.isFetchingNextPage ? <p className="text-sm text-muted-foreground">
            {filtering || botId || madeByBots ? "No files match." : "Files your bots make and files you attach show up here."}
          </p> : <ul aria-label="Files" className={view === "grid" ? "grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3" : "grid gap-1"}>
            {shown.map((file) => <FileItem key={file.id} file={file} view={view} botName={file.botId ? botNames.get(file.botId) : undefined}
              selected={panelOpen && tabs.active === file.id} onOpen={tabs.openFile} />)}
          </ul>}
        {nextCursor && <Button variant="outline" className="justify-self-center" disabled={library.isFetchingNextPage}
          onClick={() => void library.fetchNextPage()}>{library.isFetchingNextPage ? "Loading…" : "Load more"}</Button>}
        {library.isFetchNextPageError && <p role="alert" className="text-center text-sm">Could not load more files.</p>}
      </div>
    </div>
  </main>
  {wide ? panelOpen && <FileTabsPanel tabs={tabs} label="Open files" wide onClose={closePanel} />
    : <Sheet open={panelOpen} onOpenChange={(open) => { if (!open) closePanel(); }}>
      <SheetContent side="right" title="Open files" className="inset-0 w-full max-w-none p-0 sm:max-w-none">
        <FileTabsPanel tabs={tabs} label="Open files" wide={false} onClose={closePanel} />
      </SheetContent>
    </Sheet>}
  </div>;
}

function FileItem({ file, view, botName, selected, onOpen }: {
  file: LibraryFile; view: ViewMode; botName: string | undefined; selected: boolean; onOpen(file: PanelFileTab): void;
}) {
  const preview = file.sizeBytes <= ARTIFACT_INLINE_MAX_BYTES;
  const image = preview && isArtifactImage(file.mediaType);
  const chat = file.source ? file.channelId ? groupPath(file.channelId) : chatPath(file.source.threadId) : undefined;
  const details = [botName ?? (file.uploaded ? "You" : undefined), fileSize(file.sizeBytes), formatRelativeTime(file.createdAt),
    file.versionCount > 1 ? `${file.versionCount} versions` : undefined].filter(Boolean).join(" · ");
  const [broken, setBroken] = useState(false);
  const thumbnail = image && !broken
    ? <img src={artifactContentUrl(file.id, true)} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />
    : <IconFile className={view === "grid" ? "size-10 text-muted-foreground" : "size-5 text-muted-foreground"} aria-hidden />;
  const open = () => onOpen({ artifactId: file.id, name: file.name, mediaType: file.mediaType, sizeBytes: file.sizeBytes,
    // An oversized file still opens: the preview says it is too large and offers Download.
    previewPath: artifactPreviewPath(file.id), downloadHref: artifactContentUrl(file.id) });
  const trigger = <button type="button" aria-label={`Preview ${file.name}`} aria-pressed={selected} onClick={open}
    className={cn("flex min-w-0 text-left", view === "grid" ? "w-full flex-col" : "flex-1 items-center gap-3")}>
    <span className={cn("flex shrink-0 items-center justify-center overflow-hidden bg-muted",
      view === "grid" ? "aspect-[4/3] w-full rounded-t-lg" : "size-10 rounded")}>{thumbnail}</span>
    <span className={cn("min-w-0", view === "grid" && "px-3 pt-2")}>
      <span className="block truncate text-sm font-medium">{file.name}</span>
      <span className="block truncate text-xs text-muted-foreground">{details}</span>
    </span>
  </button>;
  return <li className={cn("flex min-w-0 rounded-lg border border-border", selected && "border-foreground/40 bg-muted/50", view === "grid" ? "flex-col pb-2" : "items-center gap-2 px-2 py-1.5")}>
    {trigger}
    {chat && <Link to={chat} className={cn("shrink-0 text-xs text-muted-foreground underline-offset-2 hover:underline", view === "grid" && "px-3")}>Open chat</Link>}
  </li>;
}
