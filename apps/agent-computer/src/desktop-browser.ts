import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { writeFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromiumDiagnosticTail, STDERR_TAIL_BYTES, type BrowserExit } from "./desktop-diagnostics.ts";
import { createCdp } from "./desktop-operations.ts";
import { createDesktopShutdown } from "./desktop-shutdown.ts";

const LOG_BYTES = 64 * 1024;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS = 3;
const BACKOFF_MS = 250;

type Cdp = ReturnType<typeof createCdp>;
type Exit = Omit<BrowserExit, "stderrTail">;

function appendTail(tail: Buffer, chunk: Buffer, limit: number): Buffer {
  if (chunk.length >= limit) return Buffer.from(chunk.subarray(-limit));
  return Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - limit)), chunk]);
}

export function createDesktopBrowser(options: {
  launch: () => ChildProcess;
  logPath: string;
  reportExit: (exit: BrowserExit) => void;
  diagnosticsAllowed?: () => boolean;
  now?: () => number;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  stderrDrainSignal?: () => AbortSignal;
}) {
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  const stderrDrainSignal = options.stderrDrainSignal ?? (() => AbortSignal.timeout(BACKOFF_MS));
  const ready = new EventEmitter();
  let active: { child: ChildProcess; cdp: Cdp; exited: Promise<Exit> } | undefined;
  let current: Cdp | undefined;
  let logTail: Buffer = Buffer.alloc(0);
  const stopped = new AbortController();
  const shutdown = createDesktopShutdown(
    async (signal) => active?.cdp.call("Browser.close", {}, undefined, signal),
    async () => (await active?.exited)?.code === 0,
    () => AbortSignal.timeout(5_000),
  );
  const stopping = AbortSignal.any([stopped.signal, shutdown.signal]);

  async function run(): Promise<void> {
    let restarts: number[] = [];
    while (!stopping.aborted) {
      const child = options.launch();
      const stderr = child.stderr!;
      let exitTail: Buffer = Buffer.alloc(0);
      stderr.on("data", (chunk: Buffer) => {
        if (options.diagnosticsAllowed?.() === false) return;
        logTail = appendTail(logTail, chunk, LOG_BYTES);
        exitTail = appendTail(exitTail, chunk, STDERR_TAIL_BYTES);
        try { writeFileSync(options.logPath, logTail, { mode: 0o600 }); }
        catch { /* Keep draining Chromium's pipe and retain the tail in memory. */ }
      });
      // Stream destruction can emit an error after finished() removes its listeners.
      stderr.on("error", () => undefined);

      // Each spawn gets its own pair of private descriptors and CDP session state.
      const cdp = createCdp(child.stdio[3] as Duplex, child.stdio[4] as Duplex);
      const exited = new Promise<Exit>((resolve) => {
        child.once("error", () => resolve({ code: null, signal: null }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      active = { child, cdp, exited };
      let killTimer: NodeJS.Timeout | undefined;
      cdp.signal.addEventListener("abort", () => {
        if (stopping.aborted) return;
        // Pipe loss can precede process exit. Give Chromium time to exit and retain its status.
        killTimer = setTimeout(() => {
          if (!stopping.aborted) child.kill("SIGKILL");
        }, BACKOFF_MS);
      }, { once: true });
      const startup = AbortSignal.timeout(12_000);
      void cdp.call("Browser.getVersion", {}, undefined, startup)
        .then(() => cdp.call("Browser.setDownloadBehavior", { behavior: "deny" }, undefined, startup)).then(() => {
        if (cdp.signal.aborted || stopping.aborted) return;
        current = cdp;
        ready.emit("browser");
      }).catch(cdp.disconnect);

      const exit = await exited;
      cdp.disconnect();
      clearTimeout(killTimer);
      active = undefined;
      // A descendant can inherit stderr. Bound the drain time even in that case.
      await finished(stderr, { cleanup: true, signal: stderrDrainSignal() }).catch(() => undefined);
      stderr.destroy();
      const stderrTail = options.diagnosticsAllowed?.() === false ? "" : chromiumDiagnosticTail(exitTail);
      options.reportExit({ ...exit, stderrTail });
      if (stopping.aborted) return;

      const crashedAt = now();
      restarts = restarts.filter((at) => crashedAt - at < RESTART_WINDOW_MS);
      if (restarts.length >= MAX_RESTARTS) throw new Error("Browser restart limit reached");
      try { await wait(BACKOFF_MS * 2 ** restarts.length, stopping); }
      catch (error) { if (!stopping.aborted) throw error; }
      restarts.push(now());
    }
  }

  return {
    run,
    close: shutdown.close,
    signal: stopping,
    stop() {
      stopped.abort();
      active?.child.kill();
    },
    async getCdp(signal: AbortSignal): Promise<Cdp> {
      const deadline = AbortSignal.any([stopping, signal]);
      deadline.throwIfAborted();
      while (!current || current.signal.aborted) await once(ready, "browser", { signal: deadline });
      return current;
    },
  };
}
