import { SandboxInUseError, type SandboxProvider } from "@ownbot/adapter-kit";
import type { ComputerStopReason } from "@ownbot/contracts";
import { beginBotComputerStop, recordBotComputer, type Db } from "@ownbot/db";
import { computerOwnerKey } from "../../../contracts/src/sandbox-supervisor.node.ts";
import { logEvent } from "../logging/logger.ts";

const STOP_TIMEOUT_MS = 30_000;
export const STOP_LEASE_MS = 60_000;

/** Audit and fence an exclusive stop before dispatching it to the provider. */
export function createLifecycleStop(db: Db, provider: SandboxProvider, deployment: string, idleMs: number, now: () => Date) {
  return async (
    claim: { userId: string; botId: string; owner: string; fence: number },
    computer: { providerRef: string; generation: number },
    reason: ComputerStopReason | null,
    run?: { threadId: string; runId: string },
    revoke = false,
    ifExited = false,
  ): Promise<"stopped" | "suspended" | "kept" | "lost" | "busy" | "failed"> => {
    try {
      const timestamp = now();
      const decided = await beginBotComputerStop(db, {
        ...claim, generation: computer.generation, reason, run, leaseMs: STOP_LEASE_MS, now: timestamp,
        ...(reason === "idle" ? { idleBefore: new Date(timestamp.getTime() - idleMs) } : {}),
      });
      if (decided.status === "keep") return "kept";
      if (decided.status === "lost") {
        if (reason !== null) logEvent({ event: "sandbox.claim_lost", botId: claim.botId, generation: computer.generation });
        return "lost";
      }
      await provider.stop(
        { botId: claim.botId, providerRef: computer.providerRef, generation: computer.generation },
        {
          ownerKey: computerOwnerKey(deployment, claim.userId, claim.botId), fence: claim.fence,
          ...(revoke ? { revoke: true } : {}),
          ...(ifExited ? { ifExited: true } : {}),
          ...(decided.reason === "idle" || decided.reason === "owner" ? { graceful: true, activity: decided.reason } : {}),
        },
        AbortSignal.timeout(STOP_TIMEOUT_MS),
      );
      return decided.reason === "idle" ? "suspended" : "stopped";
    } catch (error) {
      if (error instanceof SandboxInUseError) {
        return await recordBotComputer(db, { ...claim, state: "running", now: now() }) ? "busy" : "lost";
      }
      logEvent({ event: "sandbox.stop_failed", botId: claim.botId, generation: computer.generation, errorName: error instanceof Error ? error.name : typeof error });
      return "failed";
    }
  };
}
