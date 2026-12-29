import { COMPUTER_SESSION_POLICY, type SandboxAuthority } from "@ownbot/contracts";
import type { admitBotComputerSession, BotComputerRow, ComputerResourceInUse } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";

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

export async function acquireComputerSession<T>(
  input: Omit<Admission, "now"> & { signal: AbortSignal },
  admit: (input: Admission) => Promise<T>,
  now: () => Date,
  waitMs = computerWaitMs(input.lane),
  onWait?: (waiting: boolean) => void,
  waitForAccount = false,
) {
  let deadline = performance.now() + waitMs;
  let waitingSince: number | undefined;
  let reason: "computer" | "provider_writer" | undefined;
  let outcome: "admitted" | "deferred" | "failed" = "failed";
  const scope = { botId: input.botId, runId: input.runId, lane: input.lane };
  const trace = input.runId !== undefined && input.lane !== "operation";
  try {
    for (;;) {
      input.signal.throwIfAborted();
      const result = await admit({ ...input, now: now() });
      if (result !== "busy" && result !== "provider_busy") {
        if (result && typeof result === "object" && "kind" in result && result.kind !== "in_use") outcome = "admitted";
        return result;
      }
      // A durable run can wait out a writer without holding a computer session. Its run signal
      // still enforces Stop, the run lease, and the overall execution deadline.
      const accountWait = result === "provider_busy" && waitForAccount;
      const waitUntil = accountWait ? Infinity : deadline;
      const currentReason = result === "provider_busy" ? "provider_writer" : "computer";
      const started = performance.now();
      if (waitUntil <= started) {
        reason = currentReason;
        outcome = "deferred";
        return result;
      }
      if (trace && reason !== currentReason) logEvent({ event: "sandbox.admission_wait", ...scope, reason: currentReason });
      reason = currentReason;
      if (waitingSince === undefined) {
        waitingSince = started;
        onWait?.(true);
      }
      await waitForComputerAdmission(input.signal, waitUntil);
      if (accountWait) deadline += performance.now() - started;
    }
  } catch (error) {
    if (error instanceof SandboxBusyError) outcome = "deferred";
    throw error;
  } finally {
    if (waitingSince !== undefined) onWait?.(false);
    if (trace && reason) logEvent({ event: "sandbox.admission_wait_finished", ...scope, reason,
      outcome: input.signal.aborted ? "aborted" : outcome,
      waitedMs: waitingSince === undefined ? 0 : Math.round(performance.now() - waitingSince),
    });
  }
}

export async function waitForComputerResource<T>(
  attempt: () => Promise<T | ComputerResourceInUse>,
  signal: AbortSignal, deadline: number, pauseIdle?: () => () => void,
): Promise<T | ComputerResourceInUse> {
  let resumeIdle: (() => void) | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await attempt();
      if (!result || typeof result !== "object" || !("kind" in result) || result.kind !== "in_use") return result;
      signal.throwIfAborted();
      if (performance.now() >= deadline) return result;
      resumeIdle ??= pauseIdle?.();
      try {
        await waitForComputerAdmission(signal, deadline);
      } catch (error) {
        if (error instanceof SandboxBusyError && !signal.aborted) return result;
        throw error;
      }
      if (performance.now() >= deadline) return result;
    }
  } finally {
    resumeIdle?.();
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
