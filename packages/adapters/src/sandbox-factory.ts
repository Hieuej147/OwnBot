import type { SandboxProvider } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "./docker-sandbox.ts";
import { FakeSandboxProvider } from "./fake-sandbox.ts";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.ts";
import { readKubernetesSettings, type KubernetesSandboxOptions } from "./kubernetes-settings.ts";
import { NoneSandboxProvider } from "./none-sandbox.ts";

export const SANDBOX_PROVIDER_KINDS = ["none", "docker", "kubernetes", "fake"] as const;
export type SandboxProviderKind = (typeof SANDBOX_PROVIDER_KINDS)[number];

export interface SandboxSettings {
  provider: SandboxProviderKind;
  /** docker only. */
  supervisorUrl?: string;
  supervisorToken?: string;
  /** docker only: computers are reached through the supervisor (OWNBOT_SUPERVISOR_TUNNEL=client in Compose). */
  computerTunnel?: true;
  kubernetes?: KubernetesSandboxOptions;
}

/**
 * Reads the sandbox settings from the environment (.env.example): SANDBOX_PROVIDER unset or "none"
 * is off — no sandbox tool is offered and no supervisor is contacted. "docker" needs
 * SANDBOX_SUPERVISOR_URL (loopback) and SANDBOX_SUPERVISOR_TOKEN; "fake" is the in-memory provider
 * of tests, refused with NODE_ENV=production. Anything else refuses to start (explicit configuration,
 * rakazo sandbox-factory.ts).
 */
export function readSandboxSettings(env: Record<string, string | undefined>): SandboxSettings {
  const provider = (env.SANDBOX_PROVIDER ?? "").trim() || "none";
  if (!(SANDBOX_PROVIDER_KINDS as readonly string[]).includes(provider)) {
    throw new Error(`Unknown SANDBOX_PROVIDER "${provider}". Use none | docker | kubernetes | fake.`);
  }
  // The fake provider makes results up (no shell runs): never in production.
  if (provider === "fake" && env.NODE_ENV === "production") throw new Error("SANDBOX_PROVIDER=fake is for tests and refuses to start with NODE_ENV=production.");
  if (provider === "kubernetes") return { provider, kubernetes: readKubernetesSettings(env) };
  if (provider !== "docker") return { provider: provider as SandboxProviderKind };
  const supervisorUrl = env.SANDBOX_SUPERVISOR_URL?.trim() || "http://127.0.0.1:4300";
  const supervisorToken = env.SANDBOX_SUPERVISOR_TOKEN?.trim() ?? "";
  if (supervisorToken.length < 32) throw new Error("SANDBOX_PROVIDER=docker needs SANDBOX_SUPERVISOR_TOKEN (at least 32 characters).");
  return { provider: "docker", supervisorUrl, supervisorToken, ...(env.OWNBOT_SUPERVISOR_TUNNEL === "client" ? { computerTunnel: true as const } : {}) };
}

/** The provider of these settings; never a fallback to the host or to another provider. */
export function createSandboxProvider(settings: SandboxSettings): SandboxProvider {
  switch (settings.provider) {
    case "none":
      return new NoneSandboxProvider();
    case "fake":
      return new FakeSandboxProvider();
    case "kubernetes":
      if (!settings.kubernetes) throw new Error("Kubernetes sandbox settings are required");
      return new KubernetesSandboxProvider(settings.kubernetes);
    case "docker":
      return new DockerSandboxProvider({
        supervisorUrl: settings.supervisorUrl!, supervisorToken: settings.supervisorToken!, ...(settings.computerTunnel ? { computerTunnel: true } : {}),
      });
  }
}
