import { createHmac } from "node:crypto";
import { ComputerHealthSchema } from "../../../packages/contracts/src/sandbox.ts";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import { desktopKey } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { DESKTOP_START_TIMEOUT_MS } from "../../../packages/contracts/src/sandbox-desktop.ts";
import type { DockerEngine } from "./engine.ts";
import type { SupervisorConfig } from "./spec.ts";

/** Asks a computer to attach to the desktop just started in it; tests replace it. */
export type DesktopAttach = (origin: string, token: string) => Promise<boolean>;
/** Whether a computer reports an attached desktop; tests replace it. */
export type DesktopProbe = (origin: string, timeoutMs?: number) => Promise<boolean>;

export interface DesktopTarget {
  container: string;
  /** The computer API origin, `http://<ip>:<port>`. */
  origin: string;
  token: string;
  botId: string;
  ownerKey: string;
  generation: number;
}

/** The key that lets the supervisor ask the desktop to close its browser cleanly. */
export function desktopCloseKey(config: SupervisorConfig, botId: string, ownerKey: string, generation: number): string {
  return createHmac("sha256", config.masterKey).update(`ownbot.desktop.close.v1|${config.deployment}|${botId}|${ownerKey}|${generation}`).digest("hex");
}

export const desktopAttached: DesktopProbe = async (origin, timeoutMs = 2_000) => {
  try {
    const response = await fetch(new URL("/health", origin), { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    const health = ComputerHealthSchema.safeParse(await response.json());
    return response.ok && health.success && health.data.desktop === true;
  } catch {
    return false;
  }
};

export const attachDesktop: DesktopAttach = async (origin, token) => {
  try {
    const response = await fetch(new URL("/v1/desktop/attach", origin), {
      method: "POST", headers: { authorization: `Bearer ${token}` }, redirect: "error",
      signal: AbortSignal.timeout(DESKTOP_START_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Starts the managed desktop in a running computer and waits until the computer attaches to it.
 * A computer whose desktop fails to attach retires once its running work ends, and a later ensure replaces it.
 */
export async function startDesktop(engine: DockerEngine, config: SupervisorConfig, target: DesktopTarget, attach: DesktopAttach = attachDesktop): Promise<boolean> {
  const start = performance.now();
  await engine.startDesktop(target.container, desktopKey(target.token), desktopCloseKey(config, target.botId, target.ownerKey, target.generation));
  const attached = await attach(target.origin, target.token);
  if (attached) logEvent({
    event: "supervisor.desktop_attached", botId: target.botId, generation: target.generation,
    desktopMs: Math.round(performance.now() - start),
  });
  return attached;
}
