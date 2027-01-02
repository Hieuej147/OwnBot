// Pod defaults follow Rakazo's Kubernetes provider (Apache-2.0).
import { createHash } from "node:crypto";
import type { V1NetworkPolicy, V1PersistentVolumeClaim, V1Pod, V1SecurityContext, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import { TEAM_COMPUTER_BOTS, TEAM_COMPUTER_SHARED, type ProvisionRequest } from "@ownbot/adapter-kit";
import { NON_PUBLIC_IPV4, type KubernetesProviderRelease, type KubernetesSandboxOptions } from "./kubernetes-settings.ts";

export const COMPUTER_PORT = 4100;
export const PROXY_PORT = 4750;
export const COMPONENT = "app.kubernetes.io/name";
export const SCOPE = "ownbot.io/computer";
export const DEPLOYMENT = "ownbot.io/deployment";
export const BOT = "ownbot.io/bot";
export const GENERATION = "ownbot.io/generation";
export const OWNER = "ownbot.io/owner";
export const FENCE = "ownbot.io/fence";
export const SPEC = "ownbot.io/spec";
export const ATTEMPT = "ownbot.io/attempt";
export const PROXY_UID = "ownbot.io/proxy-uid";
export const REVISION = "ownbot.io/egress";
export const VERSION = "ownbot.io/provider-version";
export const CLAIM_KIND = "ownbot.io/claim-kind";
const HOME = "ownbot.io/home";

export const digest = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export function computerName(deployment: string, owner: string, bot: string) {
  return "ownbot-" + digest(deployment, owner, bot).slice(0, 38);
}

export function runtimeClass(options: KubernetesSandboxOptions, required: ProvisionRequest["requiredRuntime"]) {
  return (required === "owner" ? options.ownerRuntime : options.memberRuntime) === "runsc" ? options.runtimeClassName : undefined;
}

export interface ClaimPlan {
  name: string;
  kind: "workspace" | "desktop" | "team" | "owner-home" | "personal-home" | "relay-home";
  scope: string;
}

export function homeClaim(options: KubernetesSandboxOptions, name: string, request: ProvisionRequest, actor: string): ClaimPlan | undefined {
  if (!request.agentProvider) return;
  if (request.personalProviderHome) {
    if (request.personalProviderHome.userId !== actor || request.modelGateway || request.teamKey || request.sharedWorkspace) {
      throw new Error("Personal provider home scope mismatch");
    }
    return personalHomeClaim(options, request.agentProvider, request.personalProviderHome);
  }
  if (request.modelGateway) {
    const scope = digest(name, request.agentProvider);
    return { name: "ownbot-relay-" + scope.slice(0, 40), scope, kind: "relay-home" };
  }
  if (request.requiredRuntime !== "owner" || request.sharedWorkspace) throw new Error("Owner provider home is unavailable");
  return ownerHomeClaim(options, request.agentProvider);
}

/** The home of one member, provider and credential generation. */
export function personalHomeClaim(options: KubernetesSandboxOptions, provider: string, home: NonNullable<ProvisionRequest["personalProviderHome"]>): ClaimPlan {
  const { userId, homeRef, generation } = home;
  if (!/^[0-9a-f-]{36}$/.test(homeRef) || !Number.isSafeInteger(generation) || generation < 1) throw new Error("Personal provider home scope mismatch");
  const scope = digest(options.deployment, userId, provider, homeRef, generation);
  return { name: "ownbot-ph-" + scope.slice(0, 44), scope, kind: "personal-home" };
}

/** The owner's home of a provider, shared by the owner's bots. */
export function ownerHomeClaim(options: KubernetesSandboxOptions, provider: string): ClaimPlan {
  const scope = digest(options.deployment, provider);
  return { name: "ownbot-owner-" + scope.slice(0, 40), scope, kind: "owner-home" };
}

/** The provider home environment of computers and of sign-in: CLI updates and telemetry stay off. */
export function providerHomeEnv(release: KubernetesProviderRelease): string[] {
  return [
    "HOME=/opt/ownbot/provider-home", "DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1", "DISABLE_ERROR_REPORTING=1",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "CLAUDE_CONFIG_DIR=/opt/ownbot/provider-home", "CODEX_HOME=/opt/ownbot/provider-home",
    "OPENCODE_DISABLE_AUTOUPDATE=true", "OPENCODE_DISABLE_TELEMETRY=true", ...(release.signIn?.home ?? []),
  ];
}

export function persistentClaim(options: KubernetesSandboxOptions, plan: ClaimPlan): V1PersistentVolumeClaim {
  const workspace = plan.kind === "workspace" || plan.kind === "desktop";
  const singleNode = workspace || plan.kind === "relay-home";
  return {
    apiVersion: "v1", kind: "PersistentVolumeClaim",
    metadata: { namespace: options.namespace, name: plan.name, labels: { [DEPLOYMENT]: options.deployment, [CLAIM_KIND]: plan.kind }, annotations: { [HOME]: plan.scope } },
    spec: {
      // Provider homes can be mounted by more than one bot on different nodes.
      accessModes: [singleNode ? "ReadWriteOnce" : "ReadWriteMany"],
      storageClassName: options.storageClass,
      resources: { requests: { storage: workspace || plan.kind === "team" ? options.storageSize : options.homeStorageSize } },
    },
  };
}

/** The pod an egress proxy serves: a computer, or a provider sign-in that accepts no connections. */
export type PolicyClient = "ownbot-computer" | "ownbot-provider-login";

export function sandboxNetworkPolicies(options: KubernetesSandboxOptions, name: string, client: PolicyClient = "ownbot-computer"): [V1NetworkPolicy, V1NetworkPolicy] {
  const selector = (component: string) => ({ matchLabels: { [SCOPE]: name, [COMPONENT]: component } });
  const computer = selector(client);
  const proxy = selector("ownbot-egress-proxy");
  const policy = (suffix: string, spec: V1NetworkPolicy["spec"]): V1NetworkPolicy => ({
    apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
    metadata: { name: name + suffix, namespace: options.namespace, labels: { [DEPLOYMENT]: options.deployment, [SCOPE]: name } }, spec,
  });
  return [
    policy("", {
      podSelector: computer, policyTypes: ["Ingress", "Egress"],
      ingress: client === "ownbot-computer" ? [{
        // The typed client serializes `_from` as `from`; a plain `from` key would be dropped and admit every pod.
        _from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": options.controlNamespace } },
          podSelector: { matchLabels: { "ownbot.io/computer-client": "true" } } }],
        ports: [{ port: COMPUTER_PORT, protocol: "TCP" }],
      }] : [],
      egress: [{ to: [{ podSelector: proxy }], ports: [{ port: PROXY_PORT, protocol: "TCP" }] }],
    }),
    policy("-proxy", {
      podSelector: proxy, policyTypes: ["Ingress", "Egress"],
      ingress: [{ _from: [{ podSelector: computer }], ports: [{ port: PROXY_PORT, protocol: "TCP" }] }],
      egress: [{
        to: [{ ipBlock: { cidr: "0.0.0.0/0", except: [...new Set([...NON_PUBLIC_IPV4, ...options.excludedCidrs])] } }],
        ports: [{ port: 80, protocol: "TCP" }, { port: 443, protocol: "TCP" }],
      }, {
        to: options.dns.map((ip) => ({ ipBlock: { cidr: ip + "/32" } })),
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      }],
    }),
  ];
}

export function security(uid: number, runsc = false): V1SecurityContext {
  return {
    runAsUser: uid, runAsGroup: uid, runAsNonRoot: true, privileged: false, allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
    // gVisor's host filter remains active. Its guest must permit the namespace shell jail.
    ...(runsc ? {} : { seccompProfile: { type: "RuntimeDefault" } }),
  };
}

export function proxyPod(options: KubernetesSandboxOptions, name: string, labels: Record<string, string>, annotations: Record<string, string>, egress: ProvisionRequest["egress"]): V1Pod {
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: name + "-proxy", namespace: options.namespace, labels: { ...labels, [COMPONENT]: "ownbot-egress-proxy" }, annotations },
    spec: {
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", terminationGracePeriodSeconds: 10,
      dnsPolicy: "None", dnsConfig: { nameservers: options.dns },
      containers: [{
        name: "proxy", image: options.proxyImage, securityContext: security(65534),
        env: [{ name: "OWNBOT_EGRESS_POLICY", value: JSON.stringify(egress) },
          { name: "OWNBOT_EGRESS_DENY_CIDRS", value: options.excludedCidrs.join(",") }],
        ports: [{ containerPort: PROXY_PORT, name: "proxy", protocol: "TCP" }],
        readinessProbe: { tcpSocket: { port: PROXY_PORT }, periodSeconds: 1 },
        resources: { limits: { memory: "64Mi", cpu: "500m" } },
      }],
    },
  };
}

export function computerPod(options: KubernetesSandboxOptions, name: string, labels: Record<string, string>, annotations: Record<string, string>,
  request: ProvisionRequest, proxyIp: string, home?: ClaimPlan, team?: ClaimPlan, workspaceClaim = name): V1Pod {
  const runtimeClassName = runtimeClass(options, request.requiredRuntime);
  const sec = security(1000, Boolean(runtimeClassName));
  const volumes: V1Volume[] = [
    { name: "workspace", persistentVolumeClaim: { claimName: workspaceClaim } },
    { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
    { name: "run", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
    { name: "shm", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
  ];
  const volumeMounts: V1VolumeMount[] = [
    { name: "workspace", mountPath: "/workspace" }, { name: "tmp", mountPath: "/tmp" },
    { name: "run", mountPath: "/run" }, { name: "shm", mountPath: "/dev/shm" },
  ];
  const env: Record<string, string> = {
    OWNBOT_BOT_ID: request.botId, OWNBOT_GENERATION: String(request.generation), SANDBOX_SHELL_ISOLATION: "required",
    OWNBOT_KUBERNETES: "1", SANDBOX_MAX_SESSIONS: String(options.sessionCapacity), HTTP_PROXY: "http://egress-proxy:4750", HTTPS_PROXY: "http://egress-proxy:4750", NO_PROXY: "",
  };
  if (team) {
    env.OWNBOT_TEAM_COMPUTER = "1";
    env.OWNBOT_TEAM_READ_ONLY = "1";
    volumes.push({ name: "team", persistentVolumeClaim: { claimName: team.name, readOnly: true } });
    volumeMounts.push(
      { name: "workspace", mountPath: `${TEAM_COMPUTER_BOTS}/${request.botId}` },
      { name: "team", mountPath: TEAM_COMPUTER_SHARED, readOnly: true },
    );
  }
  if (request.agentProvider && home) {
    const release = options.providers[request.agentProvider]!;
    volumes.push({ name: "provider-runtime", persistentVolumeClaim: { claimName: release.claim, readOnly: true } },
      { name: "provider-home", persistentVolumeClaim: { claimName: home.name } });
    volumeMounts.push({ name: "provider-runtime", mountPath: "/opt/ownbot/provider-runtime", readOnly: true },
      { name: "provider-home", mountPath: "/opt/ownbot/provider-home" });
    Object.assign(env, {
      OWNBOT_SANDBOX_PROFILE: "agent", OWNBOT_AGENT_PROVIDER: request.agentProvider,
      OWNBOT_AGENT_ENTRY: "/opt/ownbot/provider-runtime/" + release.entry,
      OWNBOT_AGENT_ENV: JSON.stringify(providerHomeEnv(release)),
      ...(request.modelGateway ? { OWNBOT_AGENT_MODEL_GATEWAY: "1" } : {}),
      // A key or sign-in file saved by in-app sign-in, as the Docker supervisor passes them.
      ...(release.signIn?.key && !request.modelGateway ? { OWNBOT_AGENT_KEY_ENV: release.signIn.key } : {}),
      ...(release.signIn?.signedInFile && !request.modelGateway && !team ? { OWNBOT_AGENT_SIGNED_IN_FILE: release.signIn.signedInFile } : {}),
    });
  }
  const pod: V1Pod = {
    apiVersion: "v1", kind: "Pod",
    metadata: { name, namespace: options.namespace, labels: { ...options.podLabels, ...labels, [COMPONENT]: "ownbot-computer" },
      annotations: { ...options.podAnnotations, ...annotations } },
    spec: {
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", terminationGracePeriodSeconds: 10,
      runtimeClassName, dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] },
      hostAliases: [{ ip: proxyIp, hostnames: ["egress-proxy"] }],
      securityContext: { fsGroup: 1000, fsGroupChangePolicy: "OnRootMismatch" },
      volumes, containers: [{
        name: "computer", image: options.computerImage, securityContext: sec, stdin: true, stdinOnce: true, tty: false, volumeMounts,
        env: [...Object.entries(env).map(([name, value]) => ({ name, value })),
          { name: "OWNBOT_KUBERNETES_NODE_IP", valueFrom: { fieldRef: { fieldPath: "status.hostIP" } } }],
        ports: [{ name: "computer", containerPort: COMPUTER_PORT }],
        readinessProbe: { tcpSocket: { port: COMPUTER_PORT }, initialDelaySeconds: 1, periodSeconds: 1, timeoutSeconds: 1, failureThreshold: Math.ceil(options.readyTimeoutMs / 1000) },
        resources: { limits: { cpu: options.cpuLimit ?? (home ? "2" : "1"), memory: options.memoryLimit ?? (home ? "2Gi" : "1Gi") } },
      }],
    },
  };
  if (options.screen) addDesktop(pod, options, name, Boolean(runtimeClassName));
  return pod;
}

function addDesktop(pod: V1Pod, options: KubernetesSandboxOptions, name: string, runsc: boolean) {
  const spec = pod.spec!;
  const computer = spec.containers[0]!;
  computer.env!.push({ name: "OWNBOT_MANAGED_DESKTOP", value: "1" });
  // The desktop broker's Unix socket lives in desktop-run. gVisor gives each container its own view of a
  // volume, so it shares this one as a pod tmpfs (forwarded by containerd's pod_annotations). A shared
  // mount cannot be a subPath, so its root takes the run directory's owner and mode instead.
  const run: V1VolumeMount = runsc ? { name: "desktop-run", mountPath: "/opt/ownbot/desktop-run" }
    : { name: "desktop-run", mountPath: "/opt/ownbot/desktop-run", subPath: "run" };
  if (runsc) {
    Object.assign(pod.metadata!.annotations!, {
      "dev.gvisor.spec.mount.desktop-run.share": "pod",
      "dev.gvisor.spec.mount.desktop-run.type": "tmpfs",
      "dev.gvisor.spec.mount.desktop-run.options": "rw,rprivate,mode=0711,uid=1001,gid=1001,size=256m",
    });
  }
  computer.volumeMounts!.push({ ...run });
  spec.volumes!.push(
    { name: "desktop-run", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
    { name: "desktop-tmp", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
    { name: "desktop-shm", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
    { name: "desktop-profile", persistentVolumeClaim: { claimName: name + "-desktop" } },
  );
  const desktopSecurity = security(1001, runsc);
  spec.initContainers = [{
    name: "desktop-storage", image: options.computerImage, securityContext: desktopSecurity,
    command: ["/bin/bash", "-ec", [
      "umask 077",
      `mkdir -p /state/profile/home /state/profile/chromium${runsc ? "" : " /scratch/run"} /desktop-tmp/.X11-unix`,
      `chgrp 1001 /state/profile /state/profile/home /state/profile/chromium${runsc ? "" : " /scratch/run"} /desktop-tmp/.X11-unix`,
      "chmod 00700 /state/profile /state/profile/home /state/profile/chromium",
      ...(runsc ? [] : ["chmod 00711 /scratch/run"]),
      "chmod 01777 /desktop-tmp/.X11-unix",
    ].join("\n")],
    volumeMounts: [
      ...(runsc ? [] : [{ name: "desktop-run", mountPath: "/scratch" }]), { name: "desktop-profile", mountPath: "/state" },
      { name: "desktop-tmp", mountPath: "/desktop-tmp" },
    ],
  }];
  spec.containers.push({
    name: "desktop", image: options.computerImage, securityContext: desktopSecurity, command: ["/usr/bin/sleep", "infinity"],
    resources: { limits: { cpu: options.cpuLimit ?? "1", memory: options.memoryLimit ?? "1Gi" } },
    env: computer.env!.filter(({ name: key }) => ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "OWNBOT_GENERATION"].includes(key)),
    volumeMounts: [
      { ...run },
      { name: "desktop-profile", mountPath: "/var/lib/ownbot-desktop", subPath: "profile" },
      { name: "desktop-tmp", mountPath: "/tmp" }, { name: "desktop-shm", mountPath: "/dev/shm" },
    ],
  });
}
