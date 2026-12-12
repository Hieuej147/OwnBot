import { createHash } from "node:crypto";
import type { ProviderRelease } from "./provider-lock.ts";
import { readOnlyMount, type ReadOnlyVolumePlan } from "./read-only-volumes.ts";
import type { SupervisorConfig } from "./spec.ts";

export class ProviderConfigError extends Error {
  constructor() {
    super("The read-only provider configuration could not be verified or mounted.");
    this.name = "ProviderConfigError";
  }
}

export function planProviderConfigMounts(config: SupervisorConfig, ownerKey: string, botId: string, release: ProviderRelease, workspace = true): ReadOnlyVolumePlan {
  const mounts: ReadOnlyVolumePlan["mounts"] = [];
  const volumes = new Map<string, Record<string, string>>();
  for (const { targets, file } of release.isolation.mounts) {
    const active = targets.filter((target) => workspace || !target.startsWith("/workspace/"));
    if (active.length === 0) continue;
    const files = file ? { [file.name]: file.content } : {};
    const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
    const name = `ownbot-${config.deployment}-provider-config-${ownerKey}-${botId.toLowerCase()}-${release.id}-${digest}`;
    volumes.set(name, files);
    mounts.push(...active.map((target) => readOnlyMount(name, target, file?.name)));
  }
  return { mounts, volumes: [...volumes].map(([name, files]) => ({ name, files })) };
}
