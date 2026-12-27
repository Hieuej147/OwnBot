import type { ComputerProviderKind } from "@ownbot/contracts";
import { createSandboxProvider } from "@ownbot/adapters";
import type { Db } from "@ownbot/db";
import { type SandboxLifecycle, createSandboxLifecycle } from "./lifecycle.ts";
import type { parseSandboxSettings } from "../env.ts";

/**
 * The sandbox lifecycle of these settings, or undefined when the sandbox is off (provider "none"):
 * then no sandbox tool is offered and no supervisor is ever contacted. API and workers build the
 * same one, so the tools Always allow can name are the tools runs offer.
 */
export function sandboxLifecycle(
  db: Db,
  settings: Omit<ReturnType<typeof parseSandboxSettings>, "computerMode" | "cliLimit" | "idleMs"> & { computerMode?: "private" | "team"; cliLimit?: number; idleMs?: number },
  canUseAgentProfile?: (actorId: string) => Promise<boolean>,
): SandboxLifecycle | undefined {
  if (settings.provider === "none") return undefined;
  const provider = createSandboxProvider(settings);
  if (provider.kind === "none") return undefined;
  return createSandboxLifecycle({
    db, provider: provider as typeof provider & { kind: ComputerProviderKind },
    deployment: settings.deployment, egressCeiling: settings.egressCeiling, canUseAgentProfile,
    computerMode: settings.computerMode, cliLimit: settings.cliLimit, idleMs: settings.idleMs,
  });
}
