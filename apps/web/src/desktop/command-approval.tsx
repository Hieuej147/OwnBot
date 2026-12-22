import { useEffect, useRef, useState } from "react";
import { AuthScreen, BrandAvatar } from "../app/auth-screen";
import { Button } from "../components/ui/button";

interface CommandDetails {
  botName: string;
  screen: boolean;
  command: string;
  cwd: string;
  env: Record<string, string>;
  remainingMs: number;
}

export function CommandApproval() {
  const screen = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState<CommandDetails>();
  const [seconds, setSeconds] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    screen.current?.focus();
    let disposed = false;
    let timer: number | undefined;
    void window.__TAURI__.core.invoke<CommandDetails | null>("command_details").then((value) => {
      if (disposed || !value) return;
      const deadline = performance.now() + value.remainingMs;
      const tick = () => setSeconds(Math.max(0, Math.ceil((deadline - performance.now()) / 1000)));
      tick();
      setDetails(value);
      timer = window.setInterval(tick, 200);
    }).catch(() => { if (!disposed) setError(true); });
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, []);

  async function decide(allow: boolean) {
    if (pending) return;
    setPending(true);
    try {
      await window.__TAURI__.core.invoke("command_decide", { allow });
    } catch {
      setError(true);
      setPending(false);
    }
  }

  return (
    <div ref={screen} onKeyDown={(event) => {
      if (event.key === "Enter" || event.key === "Escape") event.preventDefault();
      if (event.key === "Escape") void decide(false);
    }} tabIndex={-1}>
      <AuthScreen title={details?.screen ? "Control your screen?" : "Run this command?"}
        description={details ? `${details.botName} ${details.screen ? "wants to control your screen." : "wants to run a command on your computer."}` : undefined}
        className="desktop-screen py-3 sm:py-3" brand={<BrandAvatar motion="waiting" compact />}>
        {details && <div className="space-y-3">
          {!details.screen && <>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted p-3 font-mono text-sm">{details.command}</pre>
            <p className="break-all text-xs text-muted-foreground">Working directory <code>{details.cwd}</code></p>
            {Object.keys(details.env).length > 0 && <details className="text-xs">
              <summary>Environment</summary>
              <pre className="max-h-20 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2">
                {Object.entries(details.env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n")}
              </pre>
            </details>}
          </>}
          <div className="flex items-center gap-2">
            <span className="grid size-10 place-items-center rounded-full"
              style={{ background: `conic-gradient(var(--primary) ${seconds * 6}deg, var(--muted) 0deg)` }}
              aria-label={`${seconds} seconds remaining`}>
              <span className="grid size-8 place-items-center rounded-full bg-card text-xs tabular-nums">{seconds}</span>
            </span>
            <div className="ml-auto flex gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={() => void decide(false)}>Deny</Button>
              <Button type="button" disabled={pending || seconds === 0} onClick={() => void decide(true)}>Run</Button>
            </div>
          </div>
        </div>}
        {error && <p role="alert" className="text-sm text-destructive">The approval dialog could not load. Close it to deny the request.</p>}
      </AuthScreen>
    </div>
  );
}
