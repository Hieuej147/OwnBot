// Adapted from Rakazo (apps/web/src/pages/shell/computer-overlay.tsx), Apache-2.0. Modified by OwnBot contributors.
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ComputerPanelStatus, ScreenAction, ScreenSession } from "@ownbot/contracts";
import { IconActivity, IconCamera, IconDeviceDesktop, IconFolder, IconTerminal2, IconX } from "@tabler/icons-react";
import { captureScreenshot } from "../../lib/panel/computer-owner";
import { saveFile } from "../../lib/save-file";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { ComputerActivity } from "./computer-activity";
import { ComputerFiles } from "./computer-files";
import { ComputerReleaseActions } from "./computer-release-actions";
import { TeachTaskPanel } from "./teach-task-panel";

const ComputerTerminal = lazy(() => import("./computer-terminal"));
const OVERLAY_TABS = [
  { id: "Screen", label: "Screen", icon: IconDeviceDesktop },
  { id: "Terminal", label: "Terminal", icon: IconTerminal2 },
  { id: "Activity", label: "Activity", icon: IconActivity },
  { id: "Files", label: "Files", icon: IconFolder },
] as const;

type OverlayTab = (typeof OVERLAY_TABS)[number]["id"];

export interface ComputerOverlayProps {
  botId: string;
  botName: string;
  status: ComputerPanelStatus["state"] | "load_error" | undefined;
  generation?: number;
  statusMessage: string;
  session: ScreenSession | null;
  error: string | null;
  busy: boolean;
  lifecycleError?: string;
  lifecyclePending: boolean;
  onStart?: () => void;
  onStop: () => void;
  takeoverId: string | undefined;
  answer: (action: ScreenAction, takeoverId?: string) => void;
  takeControl: () => Promise<ScreenSession | undefined>;
  releaseControl: () => Promise<ScreenSession | undefined>;
  retry: () => void;
  onClose: () => void;
  expanded: boolean;
  screen: ReactNode;
}

function SaveScreenshot({ botId, session, disabled }: { botId: string; session: ScreenSession; disabled: boolean }) {
  const pending = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => { pending.current?.abort(); }, []);

  async function save() {
    if (pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setSaving(true);
    setFailed(false);
    try {
      const { blob, filename } = await captureScreenshot(botId, session, abort.signal);
      if (!abort.signal.aborted) saveFile(blob, filename);
    } catch {
      if (!abort.signal.aborted) setFailed(true);
    } finally {
      pending.current = null;
      if (!abort.signal.aborted) setSaving(false);
    }
  }

  return <>
    <Button size="sm" variant="outline" disabled={disabled || saving} onClick={() => void save()}>
      <IconCamera /> {saving ? "Saving…" : "Save screenshot"}
    </Button>
    {failed && <span role="alert" className="text-sm">Could not save screenshot.</span>}
  </>;
}

/**
 * Full-window computer overlay adapted from Rakazo computer-overlay.tsx (Apache-2.0):
 * hosts the interactive screen, Take control / You have control / Needs you status, and
 * Terminal + Files tabs inside the overlay.
 */
export function ComputerOverlay({
  botId,
  botName,
  status,
  generation,
  statusMessage,
  session,
  error,
  busy,
  lifecycleError,
  lifecyclePending,
  onStart,
  onStop,
  takeoverId,
  answer,
  takeControl,
  releaseControl,
  retry,
  onClose,
  expanded,
  screen,
}: ComputerOverlayProps) {
  const [tab, setTab] = useState<OverlayTab>("Screen");
  const [openedTerminal, setOpenedTerminal] = useState<string>();
  const running = status === "running";
  const hasControl = running && session?.mode === "control";
  const terminalKey = `${botId}:${generation}`;
  const terminalOpened = openedTerminal === terminalKey;
  const selectTab = (next: OverlayTab) => {
    if (next === "Terminal" && running) setOpenedTerminal(terminalKey);
    setTab(next);
  };

  const dialog = useRef<HTMLDialogElement>(null);
  // Promoting the same dialog to the top layer preserves the iframe browsing context.
  useLayoutEffect(() => {
    const element = dialog.current!;
    if (expanded) {
      if (!element.open) element.showModal();
    } else {
      if (element.open) element.close();
      setTab("Screen");
      setOpenedTerminal(undefined);
    }
  }, [expanded]);
  useEffect(() => {
    if (!running) setOpenedTerminal(undefined);
  }, [running]);

  return (
    <dialog
      ref={dialog}
      role={expanded ? "dialog" : "presentation"}
      aria-labelledby={expanded ? `computer-overlay-title-${botId}` : undefined}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
      }}
      className={cn(expanded
        ? "fixed inset-0 m-auto flex h-[92dvh] w-[calc(100%-2rem)] max-w-6xl flex-col gap-3 overflow-hidden rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg backdrop:bg-black/20"
        : "absolute inset-0 m-0 block size-full max-h-none max-w-none bg-transparent p-0 pointer-events-none")}
    >
      {expanded && <>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" className="absolute top-3 right-3" onClick={onClose}>
          <IconX />
        </Button>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-3 pr-10">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 id={`computer-overlay-title-${botId}`} className="truncate font-heading text-base font-medium">{botName}’s computer</h2>
            {running && !takeoverId && !hasControl && (
              <span className="text-xs text-muted-foreground">{lifecyclePending ? "Stopping…" : "Running"}</span>
            )}
            {takeoverId && (
              <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium">Needs you</span>
            )}
            {hasControl && (
              <span className="rounded-full bg-accent px-2.5 py-0.5 text-xs font-medium">You have control</span>
            )}
          </div>
          <div role="tablist" aria-label="Computer view" className="flex items-center gap-1">
            {OVERLAY_TABS.map((item, index) => {
              const Icon = item.icon;
              const selected = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  id={`computer-overlay-tab-${botId}-${item.id}`}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium transition-colors",
                    selected ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted",
                  )}
                  onClick={() => selectTab(item.id)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const next = OVERLAY_TABS[(index + (event.key === "ArrowLeft" ? OVERLAY_TABS.length - 1 : 1)) % OVERLAY_TABS.length]!;
                    selectTab(next.id);
                    document.getElementById(`computer-overlay-tab-${botId}-${next.id}`)?.focus();
                  }}
                >
                  <Icon className="size-4" aria-hidden />
                  {item.label}
                </button>
              );
            })}
          </div>
          {running && (
            <div className="flex items-center gap-2">
              {session && <SaveScreenshot key={`${botId}:${generation}`} botId={botId} session={session} disabled={busy || lifecyclePending} />}
              <ComputerReleaseActions takeoverId={takeoverId} hasControl={hasControl} busy={busy || lifecyclePending} answer={answer} />
              <Button size="sm" variant="outline" disabled={lifecyclePending} onClick={onStop}>Stop computer</Button>
            </div>
          )}
          {onStart && <Button size="sm" variant="outline" disabled={lifecyclePending} onClick={onStart}>Start</Button>}
        </div>

        {lifecycleError && <p role="alert" className="text-sm">{lifecycleError}</p>}
        {error && (
          <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm">
            <p className="flex-1">{error}</p>
            <Button size="sm" variant="outline" disabled={busy} onClick={retry}>Try again</Button>
          </div>
        )}

      </>}
        <div role={expanded ? "tabpanel" : undefined}
          aria-labelledby={expanded ? `computer-overlay-tab-${botId}-${tab}` : undefined}
          className={expanded ? "flex min-h-0 flex-1 flex-col gap-3 overflow-hidden" : "size-full"}>
          <div className={expanded && tab !== "Screen" ? "hidden" : "flex size-full min-h-0 flex-col"}>
            {expanded && <TeachTaskPanel key={botId} botId={botId} screen={session}
              onDraft={onClose}
              canStart={running && !busy && !takeoverId && !lifecyclePending && session !== null}
              takeControl={takeControl} releaseControl={releaseControl} />}
            {screen}
            {expanded && (!running || !session) && (
              <div className="grid min-h-48 flex-1 place-content-center gap-3 rounded-md bg-muted/50 p-4 text-center text-sm text-muted-foreground">
                <p role="status">{statusMessage}</p>
              </div>
            )}
          </div>
          {expanded && terminalOpened && running && (
            <div className={tab === "Terminal" ? "flex min-h-0 flex-1 flex-col gap-3" : "hidden"}>
              <Button size="sm" variant="outline" className="self-end" onClick={() => setOpenedTerminal(undefined)}>Close terminal</Button>
              <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">Loading terminal…</p>}>
                <ComputerTerminal key={terminalKey} botId={botId} visible={tab === "Terminal"} />
              </Suspense>
            </div>
          )}
          {expanded && tab === "Terminal" && running && !terminalOpened &&
            <Button size="sm" variant="outline" className="self-start" onClick={() => setOpenedTerminal(terminalKey)}>Open terminal</Button>}
          {expanded && tab === "Terminal" && !running && <p role="status" className="text-sm text-muted-foreground">{statusMessage}</p>}
          {expanded && tab === "Activity" && <ComputerActivity key={botId} botId={botId} />}
          {expanded && tab === "Files" && (
            running ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto">
                <ComputerFiles key={`${botId}:${generation}`} botId={botId} control={hasControl ? session : undefined} previewContainer={dialog} />
              </div>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">{statusMessage}</p>
            )
          )}
        </div>
    </dialog>
  );
}
