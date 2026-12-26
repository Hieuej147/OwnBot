// Adapted from Rakazo (apps/web/src/pages/shell/bot-panel.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useEffect, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  IconArrowLeft,
  IconClock,
  IconDeviceDesktop,
  IconFile,
  IconFileSpreadsheet,
  IconFileText,
  IconFileTypePdf,
  IconFolder,
  IconHeadphones,
  IconMaximize,
  IconMinimize,
  IconPlus,
  IconSettings,
  IconVideo,
  IconX,
} from "@tabler/icons-react";
import type { AccountSection, BotSection } from "../../app/routes";
import { useIsMobile } from "../../hooks/use-media-query";
import type { AppearancePatch } from "../../lib/avatar/avatar";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import type { Bot, BotPatch } from "../../lib/bots/types";
import { computerStatusKey, useComputerStatus } from "../../lib/panel/computer-queries";
import { PANEL_FACES, panelTabId, type PanelFace, type PanelTab, type PanelTabId } from "../../lib/panel/side-panel-state";
import { cn } from "../../lib/utils";
import { useLeaveGuard } from "../account/draft-guard";
import { PANEL_MIN_CHAT_WIDTH, PanelResizeHandle, usePanelWidth } from "./panel-resize-handle";
import RoutinesSection from "../bots/routines/routines-section";
import BotSettings from "../bots/settings/bot-settings";
import { FilePreviewContent } from "../files/file-preview";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { IconButton } from "../ui/icon-button";
import { Sheet, SheetContent } from "../ui/sheet";
import { ComputerFiles } from "./computer-files";
import { ComputerPanel, computerStatusText } from "./computer-panel";

const FACE_META: Record<PanelFace, { label: string; icon: ReactNode }> = {
  computer: { label: "Computer", icon: <IconDeviceDesktop className="size-4" aria-hidden /> },
  files: { label: "Files", icon: <IconFolder className="size-4" aria-hidden /> },
  routines: { label: "Routines", icon: <IconClock className="size-4" aria-hidden /> },
  settings: { label: "Agent settings", icon: <IconSettings className="size-4" aria-hidden /> },
};

function tabMeta(tab: PanelTab) {
  if (typeof tab === "string") return FACE_META[tab];
  const { mediaType, name } = tab;
  const Icon = mediaType === "application/pdf" ? IconFileTypePdf
    : mediaType === "text/csv" || mediaType === "application/vnd.ms-excel" || mediaType.endsWith("spreadsheetml.sheet") || /\.tsv$/i.test(name) ? IconFileSpreadsheet
    : mediaType.startsWith("text/") || mediaType.endsWith("wordprocessingml.document") ? IconFileText
    : mediaType.startsWith("audio/") ? IconHeadphones
    : mediaType.startsWith("video/") ? IconVideo
    : IconFile;
  return { label: name, icon: <Icon className="size-4 shrink-0" aria-hidden /> };
}

export interface RightPanelProps {
  bot: Bot;
  member?: boolean;
  motion: AvatarMotionId;
  availableFaces: readonly PanelFace[];
  open: boolean;
  tabs: readonly PanelTab[];
  active: PanelTabId | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelectTab: (id: PanelTabId) => void;
  onOpenFace: (face: PanelFace) => void;
  onCloseTab: (id: PanelTabId) => void;
  onClosePanel: () => void;
  settingsSection: BotSection | null;
  onSettingsSection: (section: BotSection | null) => void;
  initialRoutine?: string | undefined;
  onSaveBot: (patch: BotPatch) => Promise<void>;
  onAppearanceChange: (patch: AppearancePatch) => Promise<void>;
  onAccountSettings: (section: AccountSection) => void;
}

/**
 * Right panel beside the bot's chat: open-face tab strip, "+" menu of unopened available faces,
 * expand/close controls, empty shortcut launcher, and mobile full-screen sheet with Back.
 * DraftGuard protects unsaved edits when switching faces, sub-pages, closing, or navigating away.
 */
export function RightPanel(props: RightPanelProps) {
  const isMobile = useIsMobile();
  const leave = useLeaveGuard();
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = usePanelWidth();
  if (!props.open) return null;

  if (isMobile) {
    return (
      <Sheet open={props.open} onOpenChange={(next) => { if (!next) leave(props.onClosePanel); }}>
        <SheetContent
          side="right"
          title="Right panel"
          className="inset-0 w-full max-w-none border-l-0 sm:max-w-none"
        >
          <RightPanelContent {...props} isMobile />
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      ref={panel}
      aria-label="Right panel"
      style={props.expanded ? undefined : { maxWidth: `calc(100% - ${PANEL_MIN_CHAT_WIDTH}px)`, ...(width ? { width } : {}) }}
      className={cn(
        "flex min-h-0 flex-col bg-background",
        props.expanded
          ? "absolute inset-0 z-20"
          : "relative w-[min(38vw,32rem)] min-w-80 shrink-0 border-l border-border",
      )}
    >
      {!props.expanded && <PanelResizeHandle panel={panel} onWidth={setWidth} />}
      <RightPanelContent {...props} isMobile={false} />
    </aside>
  );
}

function RightPanelContent({
  bot,
  member = false,
  motion,
  availableFaces,
  tabs,
  active,
  expanded,
  onToggleExpanded,
  onSelectTab,
  onOpenFace,
  onCloseTab,
  onClosePanel,
  settingsSection,
  onSettingsSection,
  initialRoutine,
  onSaveBot,
  onAppearanceChange,
  onAccountSettings,
  isMobile,
}: RightPanelProps & { isMobile: boolean }) {
  const leave = useLeaveGuard();
  const availableSet = new Set(availableFaces);
  const visibleTabs = tabs.filter((tab) => typeof tab !== "string" || availableSet.has(tab));
  const activeTab = visibleTabs.find((tab) => panelTabId(tab) === active) ?? visibleTabs[0] ?? null;
  const tabPrefix = `right-panel-tab-${bot.id}-`;
  const activeTabElementId = activeTab ? `${tabPrefix}${panelTabId(activeTab)}` : undefined;
  const activeFile = typeof activeTab === "object" ? activeTab : null;
  const unopenedAvailable = PANEL_FACES.filter(
    (face) => availableSet.has(face) && !visibleTabs.includes(face),
  );

  const panelId = `right-panel-body-${bot.id}`;
  useEffect(() => {
    if (activeFile && activeTabElementId) {
      document.getElementById(activeTabElementId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [activeFile, activeTabElementId]);

  return (
    <>
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        {isMobile && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Back"
            onClick={() => leave(onClosePanel)}
          >
            <IconArrowLeft className="size-4" aria-hidden />
            Back
          </Button>
        )}

        <div role="tablist" aria-label="Right panel tabs" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
          {visibleTabs.map((tab, index) => {
            const id = panelTabId(tab);
            const isFile = typeof tab !== "string";
            const meta = tabMeta(tab);
            const selected = activeTab === tab;
            return (
              <div
                key={id}
                className={cn(
                  "flex shrink-0 items-center rounded-md text-sm",
                  selected ? "bg-accent text-accent-foreground font-medium" : "text-muted-foreground hover:bg-muted",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  id={`${tabPrefix}${id}`}
                  aria-selected={selected}
                  aria-controls={panelId}
                  title={isFile ? meta.label : undefined}
                  tabIndex={selected ? 0 : -1}
                  className={cn("inline-flex items-center gap-1.5 px-2.5 py-1.5 outline-none", isFile && "max-w-48 min-w-0")}
                  onClick={() => {
                    if (!selected) leave(() => onSelectTab(id));
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const next = visibleTabs[(index + (event.key === "ArrowLeft" ? visibleTabs.length - 1 : 1)) % visibleTabs.length];
                    if (next) {
                      leave(() => {
                        const nextId = panelTabId(next);
                        onSelectTab(nextId);
                        document.getElementById(`${tabPrefix}${nextId}`)?.focus();
                      });
                    }
                  }}
                >
                  {meta.icon}
                  <span className="truncate">{meta.label}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close ${meta.label}`}
                  className="mr-1 grid size-5 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                  onClick={() => leave(() => onCloseTab(id))}
                >
                  <IconX className="size-3.5" aria-hidden />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {unopenedAvailable.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button type="button" variant="ghost" size="icon-sm" aria-label="Add panel" title="Add panel" />
                }
              >
                <IconPlus className="size-4" aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {unopenedAvailable.map((face) => (
                  <DropdownMenuItem
                    key={face}
                    onClick={() => leave(() => onOpenFace(face))}
                  >
                    {FACE_META[face].icon}
                    {FACE_META[face].label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {!isMobile && (
            <>
              <IconButton
                label={expanded ? "Restore panel" : "Expand panel"}
                icon={expanded ? <IconMinimize /> : <IconMaximize />}
                onClick={onToggleExpanded}
              />
              <IconButton
                label="Close panel"
                icon={<IconX />}
                onClick={() => leave(onClosePanel)}
              />
            </>
          )}
        </div>
      </div>

      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={activeTabElementId}
        className={cn("flex min-h-0 flex-1 flex-col", activeFile ? "overflow-hidden" : "overflow-y-auto p-4")}
      >
        {activeFile ? (
          <FilePreviewContent key={activeTabElementId} file={activeFile} inPanel />
        ) : activeTab === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
            <p className="text-sm text-muted-foreground">Choose a panel for {bot.name}</p>
            <div className="grid w-full max-w-xs gap-2">
              {PANEL_FACES.filter((face) => availableSet.has(face)).map((face) => (
                <Button
                  key={face}
                  type="button"
                  variant="outline"
                  className="justify-start gap-2"
                  onClick={() => onOpenFace(face)}
                >
                  {FACE_META[face].icon}
                  {FACE_META[face].label}
                </Button>
              ))}
            </div>
          </div>
        ) : activeTab === "computer" ? (
          <ComputerPanel
            key={bot.id}
            botId={bot.id}
            botName={bot.name}
            onOpenSandbox={() => {
              onOpenFace("settings");
              onSettingsSection("sandbox");
            }}
          />
        ) : activeTab === "files" ? (
          <FilesFace key={bot.id} botId={bot.id} />
        ) : activeTab === "routines" ? (
          <RoutinesSection key={bot.id} bot={bot} initialRoutine={initialRoutine} member={member} />
        ) : (
          <BotSettings
            key={bot.id}
            bot={bot}
            member={member}
            motion={motion}
            section={settingsSection}
            onSection={onSettingsSection}
            initialRoutine={initialRoutine}
            onAccount={onAccountSettings}
            onSave={onSaveBot}
            onAppearanceChange={onAppearanceChange}
            standaloneDraftGuard={false}
          />
        )}
      </div>
    </>
  );
}

function FilesFace({ botId }: { botId: string }) {
  const client = useQueryClient();
  const statusQuery = useComputerStatus(botId);
  // Cached running status can outlive a computer stopped while this tab was closed.
  const status = statusQuery.isFetchedAfterMount
    ? statusQuery.isError ? "load_error" as const : statusQuery.data?.state
    : undefined;
  if (status === "running") {
    return (
      <div className="flex flex-col gap-3">
        <ComputerFiles botId={botId} />
      </div>
    );
  }
  return (
    <div className="grid min-h-40 place-content-center gap-3 rounded-xl border border-border bg-muted/50 p-4 text-center text-sm text-muted-foreground">
      <p role="status">{status ? computerStatusText[status] : "Checking computer status…"}</p>
      {(status === "load_error" || status === "unavailable") && (
        <Button size="sm" variant="outline" onClick={() => void client.invalidateQueries({ queryKey: computerStatusKey(botId) })}>
          Check again
        </Button>
      )}
    </div>
  );
}
