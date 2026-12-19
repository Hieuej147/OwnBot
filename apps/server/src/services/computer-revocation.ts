import { pendingComputerRevocations, type Db } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";

export async function disconnectRevokedComputers(db: Db, sandbox: Pick<SandboxLifecycle, "removeNow"> | undefined,
  scope: { userId: string; botId?: string }): Promise<void> {
  if (!sandbox) return;
  for (const target of await pendingComputerRevocations(db, scope)) {
    const outcome = await sandbox.removeNow(target).catch(() => "failed");
    if (outcome === "failed") logEvent({ event: "sandbox.remove_failed", botId: target.botId, errorName: "SandboxUnavailableError" });
  }
}
