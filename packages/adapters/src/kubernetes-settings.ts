import { isIPv4 } from "node:net";

export interface KubernetesProviderRelease {
  claim: string;
  version: string;
  entry: string;
  hosts: string[];
  /** In-app sign-in, generated from the provider pins (apps/supervisor/src/kubernetes-provider-runtimes.ts). */
  signIn?: KubernetesProviderSignIn;
}

/** How the pinned release signs in, checks a home and lists models, as the Docker supervisor does. */
export interface KubernetesProviderSignIn {
  /** The sign-in command; absent for a provider that only takes an API key. */
  login?: string[];
  loginFlow?: "device" | "link" | "paste";
  acpSignIn?: true;
  mspSignIn?: true;
  /** The provider home environment of sign-in, checks and computers. */
  home: string[];
  /** Extra environment of the sign-in command only. */
  loginEnv: string[];
  /** `/bin/sh` arguments that check a home: exit 0 when signed in, or with `json`, a non-empty JSON array. */
  status: { args: string[]; json: boolean };
  /** The variable an API key saved in the home is for. */
  key?: string;
  signedInFile?: string;
  signInOptional?: true;
  catalog: { protocol: string; args: string[]; settleMs?: number };
}

const strings = (value: unknown, max = 64): value is string[] =>
  Array.isArray(value) && value.length <= max && value.every((item) => typeof item === "string" && item.length <= 4096 && !item.includes("\0"));
const environment = (value: unknown): value is string[] => strings(value) && value.every((pair) => /^[A-Z_][A-Z0-9_]*=/.test(pair));

function signInSpec(value: unknown): KubernetesProviderSignIn | undefined {
  if (value === undefined) return undefined;
  const spec = value as Partial<KubernetesProviderSignIn> | null;
  const flag = (field: unknown) => field === undefined || field === true;
  const catalog = spec?.catalog;
  if (!spec || typeof spec !== "object" || (spec.login !== undefined && (!strings(spec.login) || !spec.login[0]?.startsWith("/"))) ||
      (spec.loginFlow !== undefined && !["device", "link", "paste"].includes(spec.loginFlow)) ||
      !flag(spec.acpSignIn) || !flag(spec.mspSignIn) || !flag(spec.signInOptional) ||
      !environment(spec.home) || !environment(spec.loginEnv) ||
      !spec.status || !strings(spec.status.args) || typeof spec.status.json !== "boolean" ||
      (spec.key !== undefined && (typeof spec.key !== "string" || !/^(?:\*|[A-Z_][A-Z0-9_]*)$/.test(spec.key))) ||
      (spec.signedInFile !== undefined && (typeof spec.signedInFile !== "string" || !spec.signedInFile.startsWith("/opt/ownbot/provider-home/") || spec.signedInFile.includes(".."))) ||
      (!spec.login && !spec.key) ||
      !catalog || typeof catalog.protocol !== "string" || !/^[a-z]{1,16}$/.test(catalog.protocol) || !strings(catalog.args) ||
      (catalog.settleMs !== undefined && (!Number.isSafeInteger(catalog.settleMs) || catalog.settleMs < 0 || catalog.settleMs > 60_000))) {
    throw new Error("Invalid KUBERNETES_SANDBOX_PROVIDER_RUNTIMES sign-in");
  }
  return {
    ...(spec.login ? { login: spec.login } : {}), ...(spec.loginFlow ? { loginFlow: spec.loginFlow } : {}),
    ...(spec.acpSignIn ? { acpSignIn: true as const } : {}), ...(spec.mspSignIn ? { mspSignIn: true as const } : {}),
    home: spec.home, loginEnv: spec.loginEnv, status: { args: spec.status.args, json: spec.status.json },
    ...(spec.key ? { key: spec.key } : {}), ...(spec.signedInFile ? { signedInFile: spec.signedInFile } : {}),
    ...(spec.signInOptional ? { signInOptional: true as const } : {}),
    catalog: { protocol: catalog.protocol, args: catalog.args, ...(catalog.settleMs === undefined ? {} : { settleMs: catalog.settleMs }) },
  };
}

export interface KubernetesSandboxOptions {
  deployment: string;
  namespace: string;
  controlNamespace: string;
  computerImage: string;
  proxyImage: string;
  masterKey: string;
  runtimeClassName: string;
  ownerRuntime: "runc" | "runsc";
  memberRuntime: "runc" | "runsc";
  excludedCidrs: string[];
  dns: string[];
  storageClass?: string;
  storageSize: string;
  homeStorageSize: string;
  cpuLimit?: string;
  memoryLimit?: string;
  readyTimeoutMs: number;
  sessionCapacity: number;
  podLabels: Record<string, string>;
  podAnnotations: Record<string, string>;
  providers: Record<string, KubernetesProviderRelease>;
  screen: boolean;
}

export const NON_PUBLIC_IPV4 = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
  "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
  "224.0.0.0/4", "240.0.0.0/4",
];
const ipv4Number = (ip: string) => ip.split(".").reduce((total, byte) => total * 256 + Number(byte), 0);

function contains(cidr: string, ip: string) {
  const [network, prefix] = cidr.split("/") as [string, string];
  const size = 2 ** (32 - Number(prefix));
  return Math.floor(ipv4Number(ip) / size) === ipv4Number(network) / size;
}

export function ipv4Cidr(value: string): boolean {
  const [ip, prefix, ...rest] = value.split("/");
  if (!ip || !isIPv4(ip) || !prefix || !/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(prefix) || rest.length) return false;
  const address = ipv4Number(ip);
  return address % (2 ** (32 - Number(prefix))) === 0;
}

export function readKubernetesSettings(env: Record<string, string | undefined>): KubernetesSandboxOptions {
  const read = (name: string) => env[name]?.trim() || undefined;
  const image = (name: string) => {
    const value = read(name);
    if (!value || !/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/.test(value)) throw new Error(name + " requires an image digest");
    return value;
  };
  const runtime = (name: string, fallback: "runc" | "runsc") => {
    const value = read(name) ?? fallback;
    if (value !== "runc" && value !== "runsc") throw new Error(name + " must be runc or runsc");
    return value;
  };
  const json = (name: string): Record<string, unknown> => {
    try {
      const data: unknown = JSON.parse(read(name) ?? "{}");
      if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
    } catch { /* Report only the setting name. */ }
    throw new Error(name + " requires a JSON object");
  };
  const labels = (name: string) => {
    const values = json(name);
    if (Object.values(values).some((value) => typeof value !== "string") ||
        Object.keys(values).some((key) => key.startsWith("ownbot.io/") || key === "app.kubernetes.io/name")) {
      throw new Error(name + " requires string values and excludes OwnBot's reserved keys");
    }
    return values as Record<string, string>;
  };
  const dnsLabel = (value: string) => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(value);
  const deployment = read("SANDBOX_DEPLOYMENT") ?? "dev";
  const namespace = read("KUBERNETES_SANDBOX_NAMESPACE") ?? "ownbot-sandboxes";
  const controlNamespace = read("KUBERNETES_SANDBOX_CONTROL_NAMESPACE") ?? "ownbot";
  const runtimeClassName = read("KUBERNETES_SANDBOX_RUNTIME_CLASS_NAME") ?? "gvisor";
  if (![namespace, controlNamespace, runtimeClassName].every(dnsLabel) || namespace === controlNamespace || !/^[a-z0-9-]{1,24}$/.test(deployment)) {
    throw new Error("Invalid Kubernetes namespace, RuntimeClass, or deployment");
  }
  const masterKey = read("KUBERNETES_SANDBOX_MASTER_KEY");
  if (!masterKey || Buffer.byteLength(masterKey) < 32) throw new Error("KUBERNETES_SANDBOX_MASTER_KEY must be at least 32 bytes");
  const excludedCidrs = read("KUBERNETES_SANDBOX_EXCLUDED_CIDRS")?.split(/[,\s]+/) ?? [];
  if (!excludedCidrs.length || !excludedCidrs.every(ipv4Cidr)) throw new Error("KUBERNETES_SANDBOX_EXCLUDED_CIDRS requires canonical IPv4 pod, service, LAN and node CIDRs");
  if (read("KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED") !== "true") {
    throw new Error("KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED requires a node firewall or host-aware CNI");
  }
  const dns = (read("KUBERNETES_SANDBOX_DNS") ?? "1.1.1.1").split(/[,\s]+/);
  if (dns.length > 3 || !dns.every((ip) => isIPv4(ip) && ![...NON_PUBLIC_IPV4, ...excludedCidrs].some((cidr) => contains(cidr, ip)))) throw new Error("KUBERNETES_SANDBOX_DNS requires up to three public IPv4 resolvers outside excluded CIDRs");
  const readyTimeoutMs = Number(read("KUBERNETES_SANDBOX_READY_TIMEOUT_MS") ?? "120000");
  if (!Number.isSafeInteger(readyTimeoutMs) || readyTimeoutMs < 1000 || readyTimeoutMs > 600_000) throw new Error("Invalid KUBERNETES_SANDBOX_READY_TIMEOUT_MS");

  const sessionCapacity = Number(read("SANDBOX_MAX_SESSIONS") ?? "3");
  if (!Number.isInteger(sessionCapacity) || sessionCapacity < 1 || sessionCapacity > 8) throw new Error("Invalid SANDBOX_MAX_SESSIONS");

  const providers: KubernetesSandboxOptions["providers"] = Object.create(null);
  for (const [key, value] of Object.entries(json("KUBERNETES_SANDBOX_PROVIDER_RUNTIMES"))) {
    const release = value as Partial<KubernetesProviderRelease> | null;
    if (!dnsLabel(key) || !release || typeof release.claim !== "string" || !dnsLabel(release.claim) ||
        typeof release.entry !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(release.entry) || release.entry.split("/").some((part) => part === "." || part === "..") ||
        typeof release.version !== "string" || !/^[\w.-]{1,63}$/.test(release.version) ||
        !Array.isArray(release.hosts) || release.hosts.some((host) => typeof host !== "string")) {
      throw new Error("Invalid KUBERNETES_SANDBOX_PROVIDER_RUNTIMES entry");
    }
    const signIn = signInSpec(release.signIn);
    providers[key] = { claim: release.claim, entry: release.entry, version: release.version, hosts: release.hosts, ...(signIn ? { signIn } : {}) };
  }

  return {
    deployment, namespace, controlNamespace, runtimeClassName, masterKey, excludedCidrs, dns, readyTimeoutMs, providers, sessionCapacity,
    computerImage: image("KUBERNETES_SANDBOX_COMPUTER_IMAGE"), proxyImage: image("KUBERNETES_SANDBOX_PROXY_IMAGE"),
    ownerRuntime: runtime("KUBERNETES_SANDBOX_OWNER_RUNTIME", "runc"),
    memberRuntime: runtime("KUBERNETES_SANDBOX_MEMBER_RUNTIME", "runsc"),
    storageClass: read("KUBERNETES_SANDBOX_STORAGE_CLASS"), storageSize: read("KUBERNETES_SANDBOX_STORAGE_SIZE") ?? "10Gi",
    homeStorageSize: read("KUBERNETES_SANDBOX_HOME_STORAGE_SIZE") ?? "2Gi",
    cpuLimit: read("KUBERNETES_SANDBOX_CPU_LIMIT"), memoryLimit: read("KUBERNETES_SANDBOX_MEMORY_LIMIT"),
    podLabels: labels("KUBERNETES_SANDBOX_POD_LABELS"), podAnnotations: labels("KUBERNETES_SANDBOX_POD_ANNOTATIONS"),
    screen: read("KUBERNETES_SANDBOX_SCREEN") === "true",
  };
}
