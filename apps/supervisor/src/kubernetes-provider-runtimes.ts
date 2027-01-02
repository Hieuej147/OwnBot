// Prints KUBERNETES_SANDBOX_PROVIDER_RUNTIMES from the provider pins, so a Kubernetes deployment signs
// in, checks homes and lists models exactly as the Docker supervisor does for the same release.
//   node --experimental-transform-types apps/supervisor/src/kubernetes-provider-runtimes.ts codex=codex-runtime-0-130-0 claude=claude-runtime-2-1-0@2.1.0
import { pathToFileURL } from "node:url";
import { providerLoginCommand, providerStatusCommand } from "./provider-docker.ts";
import { inspectProviderRelease, type ProviderRelease } from "./provider-lock.ts";

export function kubernetesProviderRuntime(release: ProviderRelease, claim: string) {
  const login = providerLoginCommand(release);
  const { protocol, args, settleMs } = release.catalog;
  return {
    claim, version: release.version, entry: release.entry, hosts: [...release.hosts],
    signIn: {
      ...(login ? { login } : {}),
      ...(release.loginFlow ? { loginFlow: release.loginFlow } : {}),
      ...(release.acpSignIn ? { acpSignIn: true } : {}), ...(release.mspSignIn ? { mspSignIn: true } : {}),
      home: [...release.home], loginEnv: [...(release.loginEnv ?? [])], status: providerStatusCommand(release),
      ...(release.key ? { key: release.key } : {}), ...(release.signedInFile ? { signedInFile: release.signedInFile } : {}),
      ...(release.signInOptional ? { signInOptional: true } : {}),
      catalog: { protocol, args: [...args], ...(settleMs === undefined ? {} : { settleMs }) },
    },
  };
}

/** `provider=claim` or `provider=claim@version` arguments to the runtime map; the newest pin by default. */
export function kubernetesProviderRuntimes(specs: readonly string[]) {
  const runtimes: Record<string, ReturnType<typeof kubernetesProviderRuntime>> = {};
  for (const spec of specs) {
    const match = /^([a-z][a-z0-9-]{0,31})=([a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)(?:@([\w.-]{1,63}))?$/.exec(spec);
    const release = match && inspectProviderRelease(match[1]!, match[3]);
    if (!match || !release) throw new Error(`Unknown provider runtime ${JSON.stringify(spec)}: use provider=claim[@version] with a pinned version`);
    runtimes[release.id] = kubernetesProviderRuntime(release, match[2]!);
  }
  return runtimes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(kubernetesProviderRuntimes(process.argv.slice(2))) + "\n");
}
