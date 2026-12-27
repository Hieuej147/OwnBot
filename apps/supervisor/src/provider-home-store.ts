import { createHash } from "node:crypto";
import type { PersonalProviderHome } from "../../../packages/contracts/src/personal-providers.ts";
import type { DockerEngine } from "./engine.ts";

export const PERSONAL_HOME_LABEL = "ownbot.provider-home-ref";
const hash = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

// The owner's home keeps its existing volume name and labels, so updating does not sign the owner out.
export function ownerProviderHomeName(deployment: string, provider: string) {
  return `ownbot-${deployment}-provider-home-${provider}`;
}

export function ownerProviderHomeLabels(deployment: string, provider: string) {
  return { "ownbot.deployment": deployment, "ownbot.provider": provider, "ownbot.provider-volume": "home" };
}

export interface ProviderHomeStore {
  resolveOwner(provider: string, create?: boolean): Promise<string | undefined>;
  resolve(provider: string, home: PersonalProviderHome, create?: boolean): Promise<string | undefined>;
  remove(provider: string, home: PersonalProviderHome): Promise<void>;
  serialize<T>(home: PersonalProviderHome, task: () => Promise<T>): Promise<T>;
}

export function createLocalProviderHomeStore(deployment: string, engine: DockerEngine): ProviderHomeStore {
  const operations = new Map<string, Promise<unknown>>();
  const name = (home: PersonalProviderHome) => `ownbot-ph-${hash("personal", deployment, home.homeRef)}`;
  const labels = (provider: string, home: PersonalProviderHome) => ({
    "ownbot.deployment": deployment,
    "ownbot.provider": provider,
    "ownbot.provider-volume": "personal-home",
    "ownbot.provider-owner": hash(deployment, home.userId),
    "ownbot.provider-home-generation": String(home.generation),
    [PERSONAL_HOME_LABEL]: home.homeRef,
  });

  async function verifiedVolume(volume: string, scope: Record<string, string>, create: boolean) {
    let found = await engine.inspectVolume(volume);
    if (!found && create) {
      await engine.createVolume(volume, scope);
      found = await engine.inspectVolume(volume);
    }
    if (!found) return undefined;
    if (!Object.entries(scope).every(([key, value]) => found.labels[key] === value)) throw new Error("Provider home ownership mismatch");
    return volume;
  }

  const resolve = (provider: string, home: PersonalProviderHome, create = false) => verifiedVolume(name(home), labels(provider, home), create);

  return {
    resolveOwner: (provider, create = false) => verifiedVolume(ownerProviderHomeName(deployment, provider), ownerProviderHomeLabels(deployment, provider), create),
    resolve,
    async remove(provider, home) {
      const volume = await resolve(provider, home);
      if (!volume) return;
      const attached = await engine.listContainers({ "ownbot.deployment": deployment, "ownbot.provider": provider, [PERSONAL_HOME_LABEL]: home.homeRef });
      for (const container of attached) await engine.removeContainer(container.name);
      await engine.removeVolume(volume);
    },
    async serialize(home, task) {
      const previous = operations.get(home.homeRef);
      const next = (previous ?? Promise.resolve()).catch(() => {}).then(task);
      operations.set(home.homeRef, next);
      try {
        return await next;
      } finally {
        if (operations.get(home.homeRef) === next) operations.delete(home.homeRef);
      }
    },
  };
}
