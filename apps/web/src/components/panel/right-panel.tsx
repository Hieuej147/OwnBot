// Adapted from Rakazo (apps/web/src/pages/shell/bot-panel.tsx), Apache-2.0. Modified by OwnBot contributors.
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  IconArrowLeft,
  IconClock,
  IconDeviceDesktop,
  IconFolder,
  IconMaximize,
  IconMinimize,
  IconPlus,
  IconSettings,
  IconX,
} from "@tabler/icons-react";
import type { AccountSection, BotSection } from "../../app/routes";
import { useIsMobile } from "../../hooks/use-media-query";
import type { AppearancePatch } from "../../lib/avatar/avatar";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import type { Bot, BotPatch } from "../../lib/bots/types";
import { computerStatusKey, useComputerStatus } from "../../lib/panel/computer-queries";
import { PANEL_FACES, type PanelFace } from "../../lib/panel/side-panel-state";
import { cn } from "../../lib/utils";
import { DraftGuard, useLeaveGuard } from "../account/draft-guard";
import RoutinesSection from "../bots/routines/routines-section";
import BotSettings from "../bots/settings/bot-settings";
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

export interface RightPanelProps {
  bot: Bot;
  motion: AvatarMotionId;
  availableFaces: readonly PanelFace[];
  open: boolean;
  tabs: readonly PanelFace[];
  active: PanelFace | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelectFace: (face: PanelFace) => void;
  onOpenFace: (face: PanelFace) => void;
  onCloseFace: (face: PanelFace) => void;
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
  if (!props.open) return null;
  return (
    <DraftGuard blockNavigation>
      <RightPanelShell {...props} />
    </DraftGuard>
  );
}

function RightPanelShell(props: RightPanelProps) {
  const isMobile = useIsMobile();
  const leave = useLeaveGuard();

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
      aria-label="Right panel"
      className={cn(
        "flex min-h-0 flex-col bg-background",
        props.expanded
          ? "absolute inset-0 z-20"
          : "relative w-[min(38vw,32rem)] shrink-0 border-l border-border",
      )}
    >
      <RightPanelContent {...props} isMobile={false} />
    </aside>
  );
}

function RightPanelContent({
  bot,
  motion,
  availableFaces,
  tabs,
  active,
  expanded,
  onToggleExpanded,
  onSelectFace,
  onOpenFace,
  onCloseFace,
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
  const visibleTabs = tabs.filter((face) => availableSet.has(face));
  const activeFace = active && visibleTabs.includes(active) ? active : (visibleTabs[0] ?? null);
  const unopenedAvailable = PANEL_FACES.filter(
    (face) => availableSet.has(face) && !visibleTabs.includes(face),
  );

  const tabId = (face: PanelFace) => `right-panel-tab-${bot.id}-${face}`;
  const panelId = `right-panel-body-${bot.id}`;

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
          {visibleTabs.map((face, index) => {
            const meta = FACE_META[face];
            const selected = activeFace === face;
            return (
              <div
                key={face}
                className={cn(
                  "flex shrink-0 items-center rounded-md text-sm",
                  selected ? "bg-accent text-accent-foreground font-medium" : "text-muted-foreground hover:bg-muted",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  id={tabId(face)}
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 outline-none"
                  onClick={() => {
                    if (face !== activeFace) leave(() => onSelectFace(face));
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const next = visibleTabs[(index + (event.key === "ArrowLeft" ? visibleTabs.length - 1 : 1)) % visibleTabs.length];
                    if (next) {
                      leave(() => {
                        onSelectFace(next);
                        document.getElementById(tabId(next))?.focus();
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
                  onClick={() => leave(() => onCloseFace(face))}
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
        aria-labelledby={activeFace ? tabId(activeFace) : undefined}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
      >
        {activeFace === null ? (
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
        ) : activeFace === "computer" ? (
          <ComputerPanel
            key={bot.id}
            botId={bot.id}
            botName={bot.name}
            onOpenSandbox={() => {
              onOpenFace("settings");
              onSettingsSection("sandbox");
            }}
          />
        ) : activeFace === "files" ? (
          <FilesFace key={bot.id} botId={bot.id} />
        ) : activeFace === "routines" ? (
          <RoutinesSection key={bot.id} bot={bot} initialRoutine={initialRoutine} />
        ) : (
          <BotSettings
            key={bot.id}
            bot={bot}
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
