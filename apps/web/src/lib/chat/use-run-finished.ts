import { useEffect, useRef } from "react";
import { useAuiState } from "@assistant-ui/react";

/** Calls `callback` each time a run of the open chat ends (finished, failed or stopped). */
export function useOnRunFinished(callback: () => void): void {
  const running = useAuiState((state) => state.thread.isRunning);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) callback();
    wasRunning.current = running;
  }, [running, callback]);
}
