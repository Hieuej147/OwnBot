import { useCallback, useRef, useState } from "react";

/** Runs one change at a time and keeps the reason the last one failed. */
export function useAction(describe: (error: unknown) => string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const running = useRef(false);
  const latest = useRef(describe);
  latest.current = describe;
  const run = useCallback(async (work: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try { await work(); return true; }
    catch (cause) { setError(latest.current(cause)); return false; }
    finally { running.current = false; setBusy(false); }
  }, []);
  return { busy, error, run };
}
