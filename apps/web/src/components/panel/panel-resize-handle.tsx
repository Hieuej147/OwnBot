// Adapted from Rakazo (apps/web/src/pages/shell/resizable-side-panel.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useEffect, useRef, useState, type PointerEvent } from "react";

const STORAGE_KEY = "ownbot:right-panel-width";
export const PANEL_MIN_WIDTH = 320;
const PANEL_MAX_WIDTH = 1200;
/** The chat keeps at least this much room beside the panel. */
export const PANEL_MIN_CHAT_WIDTH = 360;
const KEY_STEP = 32;

function savedWidth(): number | undefined {
  try {
    const saved = Number(window.localStorage.getItem(STORAGE_KEY));
    if (saved >= PANEL_MIN_WIDTH) return Math.min(PANEL_MAX_WIDTH, saved);
  } catch {
    /* Storage may be disabled. */
  }
  return undefined;
}

/** The width the person chose for the right panel, kept between visits; undefined keeps the default width. */
export function usePanelWidth() {
  const [width, setWidth] = useState(savedWidth);
  useEffect(() => {
    if (width === undefined) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, String(Math.round(width)));
    } catch {
      /* Storage may be disabled. */
    }
  }, [width]);
  return [width, setWidth] as const;
}

/** The widest the panel may be beside the chat in `container`. */
function maximumWidth(container: Element | null | undefined): number {
  const room = (container?.clientWidth ?? window.innerWidth) - PANEL_MIN_CHAT_WIDTH;
  return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, room));
}

/** A drag and keyboard handle on the panel's leading edge. */
export function PanelResizeHandle({ panel, onWidth }: {
  panel: { current: HTMLElement | null };
  onWidth(width: number): void;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [width, setShownWidth] = useState<number>();
  const set = (next: number) => {
    const clamped = Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(maximumWidth(panel.current?.parentElement), next)));
    setShownWidth(clamped);
    onWidth(clamped);
  };
  const current = () => panel.current?.getBoundingClientRect().width ?? PANEL_MIN_WIDTH;
  const stop = (event: PointerEvent<HTMLHRElement>) => {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return (
    <hr
      tabIndex={0}
      aria-label="Resize panel"
      aria-orientation="vertical"
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuenow={width}
      className="absolute inset-y-0 start-0 z-30 m-0 h-full w-1.5 -translate-x-1/2 touch-none cursor-col-resize border-0 bg-transparent hover:bg-border focus-visible:bg-border focus-visible:outline-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: current() };
      }}
      onPointerMove={(event) => {
        if (drag.current) set(drag.current.width + drag.current.x - event.clientX);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          set(current() + (event.key === "ArrowLeft" ? KEY_STEP : -KEY_STEP));
        } else if (event.key === "Home") {
          event.preventDefault();
          set(PANEL_MIN_WIDTH);
        } else if (event.key === "End") {
          event.preventDefault();
          set(maximumWidth(panel.current?.parentElement));
        }
      }}
    />
  );
}
