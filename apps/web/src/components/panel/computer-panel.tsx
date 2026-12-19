// Adapted from Rakazo (apps/web/src/pages/shell/computer-panel.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconMaximize } from "@tabler/icons-react";
import { botPath } from "../../app/routes";
import { useComputer } from "../../lib/panel/use-computer";
import { Button } from "../ui/button";
import { ComputerOverlay } from "./computer-overlay";
import { ComputerMaintenancePanel } from "./computer-maintenance";
import { ComputerView } from "./computer-view";

export const computerStatusText = {
  off: "Off",
  starting: "Starting…",
  suspending: "Stopping the computer…",
  suspended: "Asleep",
  running: "Connecting to screen…",
  error: "The computer could not start.",
  firewall_required: "Web access requires the host firewall. Ask the operator to configure it, or turn off Web access in Sandbox settings.",
  unavailable: "Computer screens are unavailable on this server.",
  load_error: "Could not check the computer status.",
} as const;

/**
 * Computer panel face adapted from Rakazo computer-panel.tsx (Apache-2.0):
 * renders a live screen preview card with status and an "Open" action that launches the
 * full-window ComputerOverlay containing screen control, Terminal, and Files.
 */
export function ComputerPanel({
  botId,
  botName,
  onOpenSandbox,
}: {
  botId: string;
  botName: string;
  onOpenSandbox?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const openButton = useRef<HTMLButtonElement>(null);
  // The generation whose closed preview screen was already asked for again.
  const reconnected = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (import.meta.env.DEV) performance.mark("ownbot.screen.panel-open");
  }, [botId]);
  const computer = useComputer(botId);
  const { session, status, error, busy, takeoverId, answer, retry, generation, lifecycle, manage, desktopOff, openScreen } = computer;
  const settings = botPath(botId, "sandbox");
  const running = status === "running";
  const hasControl = running && session?.mode === "control";
  const statusMessage = lifecycle?.action === "stop" ? computerStatusText.suspending
    : status ? computerStatusText[status] : "Checking computer status…";
  const canStart = status === "off" || status === "suspended" || status === "error";
  const opening = useRef(false);
  const showOpenScreen = running && desktopOff && !session && lifecycle?.action !== "stop";
  useLayoutEffect(() => {
    if (showOpenScreen || !opening.current) return;
    opening.current = false;
    if (document.activeElement !== document.body) return;
    if (expanded) document.getElementById(`computer-overlay-tab-${botId}-Screen`)?.focus();
    else openButton.current?.focus();
  }, [showOpenScreen, expanded, botId]);

  const emptyScreen = <div className="grid size-full min-h-0 place-content-center gap-3 px-4 text-center text-sm text-muted-foreground">
    {(!error || !running || showOpenScreen) && <p role="status">{showOpenScreen && !busy ? "The bot is working without a screen." : statusMessage}</p>}
    {showOpenScreen && <Button type="button" size="sm" variant="outline" className="justify-self-center"
      aria-disabled={busy} onFocus={() => { opening.current = true; }} onBlur={() => { opening.current = false; }}
      onClick={() => { if (!busy) openScreen(); }}>
      Open screen
    </Button>}
    {!expanded && status === "firewall_required" && (
      <Link className="underline" to={settings} onClick={(event) => {
        if (!onOpenSandbox) return;
        event.preventDefault();
        onOpenSandbox();
      }}>Sandbox settings</Link>
    )}
    {!expanded && (status === "load_error" || status === "unavailable") && (
      <Button size="sm" variant="outline" onClick={retry}>Check again</Button>
    )}
  </div>;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {running && !takeoverId && !hasControl && (
            <span className="text-xs text-muted-foreground">Running</span>
          )}
          {takeoverId && (
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium">Needs you</span>
          )}
          {hasControl && (
            <span className="rounded-full bg-accent px-2.5 py-0.5 text-xs font-medium">You have control</span>
          )}
        </div>
        {running && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            ref={openButton}
            className={expanded ? "hidden" : undefined}
            data-testid="computer-preview-open"
            onClick={() => setExpanded(true)}
          >
            <IconMaximize className="size-4" aria-hidden />
            Open
          </Button>
        )}
        {!expanded && canStart && (
          <Button size="sm" variant="outline" disabled={Boolean(lifecycle?.action)}
            onClick={() => { void manage(status === "suspended" ? "wake" : "start"); }}>
            {status === "suspended" ? "Wake" : "Start"}
          </Button>
        )}
      </div>

      <div
        data-testid="computer-preview"
        className="group relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-border bg-muted/50"
      >
        {!expanded && (!running || !session) && emptyScreen}
        <ComputerOverlay
          expanded={expanded}
          screen={running && session ? <ComputerView key={JSON.stringify([botId, generation, session.mode, session.url])} session={session} onRetry={retry} busy={busy} preview={!expanded}
            onDisconnect={() => {
              // The preview cannot be clicked: a computer replaced under the same generation
              // (a new image) gets one fresh screen; a screen that closes again stays closed.
              if (expanded || reconnected.current === generation) return;
              reconnected.current = generation;
              retry();
            }} /> : expanded ? emptyScreen : null}
          botId={botId}
          botName={botName}
          status={status}
          generation={generation}
          statusMessage={statusMessage}
          session={session}
          error={error}
          busy={busy}
          lifecycleError={lifecycle?.error}
          lifecyclePending={Boolean(lifecycle?.action)}
          onStop={() => { void manage("stop"); }}
          onStart={canStart ? () => { void manage(status === "suspended" ? "wake" : "start"); } : undefined}
          takeoverId={takeoverId}
          answer={answer}
          takeControl={computer.takeControl}
          releaseControl={computer.releaseControl}
          retry={retry}
          onClose={() => {
            setExpanded(false);
            requestAnimationFrame(() => openButton.current?.focus());
          }}
        />
      </div>

      {!expanded && lifecycle?.error && <p role="alert" className="text-sm">{lifecycle.error}</p>}
      {!expanded && error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <p>{error}</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={retry}>Try again</Button>
        </div>
      )}

      {!expanded && status && status !== "unavailable" && status !== "load_error" &&
        <ComputerMaintenancePanel key={botId} botId={botId} status={status} />}

      <Link
        className="self-start text-sm underline"
        to={`${settings}#website-logins`}
        onClick={(event) => {
          if (!onOpenSandbox) return;
          event.preventDefault();
          onOpenSandbox();
        }}
      >
        Website logins
      </Link>

    </div>
  );
}
