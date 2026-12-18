import { COMPUTER_SESSION_POLICY, type SandboxAuthority } from "@ownbot/contracts";
import type { admitBotComputerSession, BotComputerRow } from "@ownbot/db";

export class SandboxBusyError extends Error {
  constructor() {
    super("the sandbox is busy");
    this.name = "SandboxBusyError";
  }
}

/** The computer refused the CLI before it spawned a process. */
export class ComputerLaunchBusy extends SandboxBusyError {}

type Admission = Parameters<typeof admitBotComputerSession>[1];

export function computerWaitMs(lane: Admission["lane"], override?: number): number {
  return override ?? COMPUTER_SESSION_POLICY[lane].waitMs;
}

export async function waitForComputerAdmission(signal: AbortSignal, deadline: number, onWait?: (waiting: boolean) => void) {
  signal.throwIfAborted();
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new SandboxBusyError();
  onWait?.(true);
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, Math.min(250, remaining));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  } finally {
    onWait?.(false);
  }
}

export async function acquireComputerSession(
  input: Omit<Admission, "now"> & { signal: AbortSignal },
  admit: (input: Admission) => ReturnType<typeof admitBotComputerSession>,
  now: () => Date,
  waitMs = computerWaitMs(input.lane),
  onWait?: (waiting: boolean) => void,
) {
  const deadline = performance.now() + waitMs;
  let waiting = false;
  try {
    for (;;) {
      input.signal.throwIfAborted();
      const result = await admit({ ...input, now: now() });
      if (result !== "busy") return result;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return result;
      if (!waiting) {
        waiting = true;
        onWait?.(true);
      }
      await waitForComputerAdmission(input.signal, deadline);
    }
  } finally {
    if (waiting) onWait?.(false);
  }
}

export function computerAuthority(
  scope: { userId: string; botId: string },
  row: Pick<BotComputerRow, "generation" | "fence">,
  id: string, ttlMs: number, now: Date, runId = id, shared = false,
): SandboxAuthority {
  return {
    userId: scope.userId, botId: scope.botId, runId,
    generation: row.generation, fence: row.fence, operationId: id,
    issuedAt: now.getTime(), expiresAt: now.getTime() + ttlMs,
    ...(shared ? { sessionId: id } : {}),
  };
}
