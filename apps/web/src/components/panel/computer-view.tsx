// Adapted from Rakazo (apps/web/src/pages/shell/computer-view.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useEffect, useRef, useState } from "react";
import type { ScreenSession } from "@ownbot/contracts";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

const frameTimings = ["html-response", "modules-ready", "rfb-connected", "first-frame"];

function screenSource(url: string): string {
  if (!import.meta.env.DEV) return url;
  const source = new URL(url);
  source.hash = "ownbot_screen_timing=1";
  return source.href;
}

// The isolated screen has an opaque origin. Match its WindowProxy before using a message.
export function ComputerView({
  session,
  onRetry,
  onDisconnect,
  busy,
  preview = false,
}: {
  session: ScreenSession;
  onRetry: () => void;
  /** The screen closed after it opened, e.g. the computer was replaced. */
  onDisconnect?: () => void;
  busy: boolean;
  preview?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const disconnected = useRef(onDisconnect);
  disconnected.current = onDisconnect;
  const readOnly = preview || session.mode === "view";
  const syncInput = () => frame.current?.contentWindow?.postMessage({ ownbotScreenInput: !readOnly }, "*");
  useEffect(syncInput, [readOnly]);
  const [connection, setConnection] = useState<"connecting" | "connected" | "failed">("connecting");
  useEffect(() => {
    const timeout = setTimeout(() => setConnection("failed"), 15_000);
    function receive(event: MessageEvent) {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow) return;
      if (import.meta.env.DEV && frameTimings.includes(event.data?.ownbotScreenTiming)) {
        const startTime = event.data.at - performance.timeOrigin;
        if (Number.isFinite(startTime) && startTime >= 0 && startTime <= performance.now()) {
          performance.mark(`ownbot.screen.${event.data.ownbotScreenTiming}`, { startTime });
        }
      }
      if (event.data?.ownbotScreen === "connected") {
        clearTimeout(timeout);
        setConnection("connected");
      }
      if (event.data?.ownbotScreen === "disconnected") {
        clearTimeout(timeout);
        setConnection("failed");
        disconnected.current?.();
      }
    }
    window.addEventListener("message", receive);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
    };
  }, []);

  return (
    <div className={cn("relative overflow-hidden rounded-md bg-black", preview ? "size-full" : "min-h-48 flex-1")}>
      <iframe
        ref={frame}
        title="Bot computer screen"
        src={screenSource(session.url)}
        onLoad={() => {
          syncInput();
          if (import.meta.env.DEV) performance.mark("ownbot.screen.iframe-load");
        }}
        sandbox="allow-scripts allow-pointer-lock"
        referrerPolicy="no-referrer"
        inert={readOnly}
        tabIndex={readOnly ? -1 : undefined}
        className={`absolute inset-0 size-full border-0 ${readOnly ? "pointer-events-none" : ""}`}
      />
      {connection === "connecting" && (
        <p role="status" className="pointer-events-none absolute inset-x-0 top-0 bg-black/70 px-3 py-2 text-center text-xs text-white">
          Connecting to screen…
        </p>
      )}
      {connection === "failed" && (
        <div role="alert" className="absolute inset-0 grid place-content-center gap-2 bg-background/95 p-4 text-center text-sm">
          <p>The screen connection closed.</p>
          {!preview && (
            <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}>
              Retry screen
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
