import { endBotComputerSession, recordBotComputer, releaseBotComputer, type ComputerSessionClaim, type Db } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import { STOP_LEASE_MS, type createLifecycleStop } from "./lifecycle-hold.ts";

export async function finishComputerSession(db: Db, session: ComputerSessionClaim, options: {
  dirty: boolean;
  /** The computer did not answer, or did not report how this session ended. */
  unconfirmed?: boolean;
  now: () => Date;
  stop: ReturnType<typeof createLifecycleStop>;
  run?: { threadId: string; runId: string };
  preserveActivity?: boolean;
}): Promise<boolean> {
  const { userId, botId, generation, providerRef } = session.row;
  let stopped = false;
  try {
    const claim = await endBotComputerSession(db, session, { ...options, now: options.now(), stopLeaseMs: STOP_LEASE_MS });
    if (!claim) return false;
    const held = { userId, botId, owner: claim.owner, fence: claim.fence };
    const outcome = await options.stop(held, { generation, providerRef: providerRef ?? "" }, "dirty", options.run);
    stopped = outcome === "stopped";
    if (outcome === "failed") await recordBotComputer(db, { ...held, state: "error", dirty: true, now: options.now() });
    await releaseBotComputer(db, { ...held, stopped, now: options.now() });
  } catch {
    logEvent({ event: "sandbox.workspace_checkpoint_failed", botId, generation });
  }
  return stopped;
}
