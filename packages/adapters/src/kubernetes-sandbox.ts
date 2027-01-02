// Kubernetes lifecycle and stream setup adapted from Rakazo (Apache-2.0).
import { createHmac, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type * as Kubernetes from "@kubernetes/client-node";
import {
  ModelGatewayProviderSchema, CommandJobStatusSchema, ComputerHealthSchema, EgressPolicySchema, OwnerFileListSchema,
  SandboxInUseError, SandboxRequestError, SandboxUnavailableError, SupervisorJobRequestSchema, WorkspaceRequestSchema,
  WORKSPACE_OPERATION_TIMEOUT_MS, WORKSPACE_PREVIEW_MAX_BYTES, computerOwnerKey, desktopKey, logEvent, teamComputerKey,
  type CommandRequest, type ComputerRef, type DesktopDispatch, type EnsureResponse, type SupervisorJobRequest, type WorkspaceRequest, type ProvisionRequest, type SandboxContext, type SandboxProvider, type StopRequest,
} from "@ownbot/adapter-kit";
import { ManagedComputerClient, readBounded, RESPONSE_MAX_BYTES, signAuthority } from "./managed-computer-client.ts";
import { WORKSPACE_STATE, copyWorkspaceCommand, workspaceHelper, workspaceState, type WorkspaceState } from "./kubernetes-workspace.ts";
import { mountSkillSnapshot, skillSnapshot } from "./kubernetes-skills.ts";
import type { KubernetesSandboxOptions } from "./kubernetes-settings.ts";
import {
  ATTEMPT, BOT, COMPONENT, COMPUTER_PORT, DEPLOYMENT, FENCE, GENERATION, OWNER, PROXY_UID, REVISION, SCOPE, SPEC, VERSION,
  computerName, computerPod, digest, homeClaim, persistentClaim, proxyPod, runtimeClass, sandboxNetworkPolicies, type ClaimPlan,
} from "./kubernetes-resources.ts";

const REQUEST_MS = 10_000;
const INVENTORY_PAGE_SIZE = 200;
type Target = EnsureResponse & { webAccess: boolean };
type Metadata = Kubernetes.V1ObjectMeta;
type Pod = Kubernetes.V1Pod;
type KubeObject = { metadata?: Metadata };

export interface KubernetesSandboxSdk {
  core: Pick<Kubernetes.CoreV1Api, "createNamespacedPod" | "readNamespacedPod" | "listNamespacedPod" | "deleteNamespacedPod"
    | "createNamespacedPersistentVolumeClaim" | "readNamespacedPersistentVolumeClaim" | "replaceNamespacedPersistentVolumeClaim"
    | "deleteNamespacedPersistentVolumeClaim" | "createNamespacedConfigMap">;
  network: Pick<Kubernetes.NetworkingV1Api, "createNamespacedNetworkPolicy" | "readNamespacedNetworkPolicy">;
  attach: Pick<Kubernetes.Attach, "attach">;
  exec: Pick<Kubernetes.Exec, "exec">;
}
type ExecSocket = Awaited<ReturnType<KubernetesSandboxSdk["exec"]["exec"]>>;

let kubernetesModule: Promise<typeof Kubernetes> | undefined;
const loadKubernetes = () => kubernetesModule ??= import("@kubernetes/client-node");

function status(error: unknown, code: number) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function terminal(pod: Pod) {
  return pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded" || Boolean(pod.metadata?.deletionTimestamp);
}

function ready(pod: Pod) {
  return !!pod.status?.podIP && pod.status.phase === "Running" && pod.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True");
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export class KubernetesSandboxProvider extends ManagedComputerClient implements SandboxProvider {
  readonly kind = "kubernetes" as const;
  static requireInAppCliSignIn(): never {
    throw new SandboxUnavailableError("kubernetes_cli_signin_unavailable");
  }

  private clientsValue?: Promise<KubernetesSandboxSdk>;
  private readonly computers = new Map<string, Target>();
  private readonly desktops = new Map<string, Promise<boolean>>();

  constructor(private readonly options: KubernetesSandboxOptions, sdk?: KubernetesSandboxSdk, fetcher = globalThis.fetch) {
    super(fetcher);
    if (sdk) this.clientsValue = Promise.resolve(sdk);
  }

  private clients() {
    return this.clientsValue ??= loadKubernetes().then(({ KubeConfig, CoreV1Api, NetworkingV1Api, Attach, Exec }) => {
      const config = new KubeConfig();
      config.loadFromDefault();
      return { core: config.makeApiClient(CoreV1Api), network: config.makeApiClient(NetworkingV1Api), attach: new Attach(config), exec: new Exec(config) };
    });
  }

  private async api<T>(signal: AbortSignal, call: (sdk: KubernetesSandboxSdk, options: Kubernetes.ConfigurationOptions) => Promise<T>) {
    signal.throwIfAborted();
    const limit = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);
    return bounded(Promise.all([this.clients(), loadKubernetes()]).then(([sdk, { Observable }]) => {
      limit.throwIfAborted();
      return call(sdk, {
        middlewareMergeStrategy: "append",
        middleware: [{
          pre: (request) => {
            request.setSignal(limit);
            return new Observable(Promise.resolve(request));
          },
          post: (response) => new Observable(Promise.resolve(response)),
        }],
      });
    }), limit);
  }

  private location(name: string) {
    return { name, namespace: this.options.namespace };
  }

  private async read<T>(call: () => Promise<T>) {
    try { return await call(); } catch (error) {
      if (!status(error, 404)) throw error;
    }
  }

  private pod(name: string, signal: AbortSignal): Promise<Pod | undefined> {
    return this.read(() => this.api<Pod>(signal, ({ core }, opts) => core.readNamespacedPod(this.location(name), opts)));
  }

  private owned(pod: Pod, request: Pick<ProvisionRequest, "ownerKey" | "botId">, name: string, component: string) {
    const { metadata } = pod;
    if (!metadata?.uid || metadata.labels?.[DEPLOYMENT] !== this.options.deployment || metadata.labels?.[SCOPE] !== name ||
        metadata.labels?.[BOT] !== request.botId || metadata.labels?.[COMPONENT] !== component || metadata.annotations?.[OWNER] !== request.ownerKey) {
      throw new SandboxUnavailableError();
    }
    return metadata;
  }

  private async waitForPod(name: string, signal: AbortSignal, accept: (pod: Pod) => boolean): Promise<Pod> {
    for (;;) {
      const pod = await this.pod(name, signal);
      if (!pod || terminal(pod)) throw new SandboxUnavailableError();
      if (accept(pod)) return pod;
      await delay(500, undefined, { signal });
    }
  }

  private async deletePod(pod: Pod, signal: AbortSignal) {
    const { name, uid, resourceVersion } = pod.metadata ?? {};
    if (!name || !uid || !resourceVersion) throw new SandboxUnavailableError();
    await this.read(() => this.api(signal, ({ core }, opts) => core.deleteNamespacedPod({
      ...this.location(name), body: { propagationPolicy: "Background", preconditions: { uid, resourceVersion } },
    }, opts)));
    for (;;) {
      const found = await this.pod(name, signal);
      if (!found || found.metadata?.uid !== uid) return;
      await delay(500, undefined, { signal });
    }
  }

  private async createOrRead<T extends KubeObject>(
    create: () => Promise<T>, read: () => Promise<T | undefined>,
  ): Promise<{ resource: T; created: boolean }> {
    const existing = await read();
    if (existing) return { resource: existing, created: false };
    try { return { resource: await create(), created: true }; }
    catch (error) {
      if (status(error, 409)) {
        const winner = await read();
        if (winner) return { resource: winner, created: false };
      }
      throw error;
    }
  }

  private async ensureClaim(plan: ClaimPlan, signal: AbortSignal) {
    const body = persistentClaim(this.options, plan);
    const { resource } = await this.createOrRead<Kubernetes.V1PersistentVolumeClaim>(
      () => this.api(signal, ({ core }, opts) => core.createNamespacedPersistentVolumeClaim({ namespace: this.options.namespace, body }, opts)),
      () => this.read(() => this.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(this.location(plan.name), opts))));
    this.checkClaim(resource, plan);
    return resource;
  }

  private checkClaim(resource: Kubernetes.V1PersistentVolumeClaim, plan: ClaimPlan) {
    const body = persistentClaim(this.options, plan);
    if (resource.metadata?.deletionTimestamp || !Object.entries(body.metadata!.labels!).every(([key, value]) => resource.metadata?.labels?.[key] === value) ||
        !Object.entries(body.metadata!.annotations!).every(([key, value]) => resource.metadata?.annotations?.[key] === value)) {
      throw new SandboxUnavailableError();
    }
  }

  private async readClaim(plan: ClaimPlan, signal: AbortSignal) {
    const claim = await this.read(() => this.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(this.location(plan.name), opts)));
    if (claim) this.checkClaim(claim, plan);
    return claim;
  }

  private async writeWorkspaceState(claim: Kubernetes.V1PersistentVolumeClaim, state: WorkspaceState, signal: AbortSignal) {
    const { uid, name, annotations } = claim.metadata ?? {};
    if (!uid || !name) throw new SandboxUnavailableError("backup_failed");
    const location = this.location(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      // The binder can update status and resourceVersion independently of the workspace pointer.
      const resource = await this.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(location, opts));
      const metadata = resource.metadata;
      if (!metadata?.resourceVersion || metadata.uid !== uid || metadata.deletionTimestamp ||
          metadata.annotations?.[WORKSPACE_STATE] !== annotations?.[WORKSPACE_STATE]) throw new SandboxInUseError();
      const { status: _status, ...body } = resource;
      body.metadata = { ...metadata, annotations: { ...metadata.annotations, [WORKSPACE_STATE]: JSON.stringify(state) } };
      try {
        return await this.api(signal, ({ core }, opts) => core.replaceNamespacedPersistentVolumeClaim({ ...location, body }, opts));
      } catch (error) {
        if (!status(error, 409)) throw error;
      }
    }
    throw new SandboxInUseError();
  }

  private async removeClaim(plan: ClaimPlan, signal: AbortSignal) {
    const { uid, resourceVersion } = (await this.readClaim(plan, signal))?.metadata ?? {};
    if (!uid || !resourceVersion) return;
    await this.read(() => this.api(signal, ({ core }, opts) => core.deleteNamespacedPersistentVolumeClaim({
      ...this.location(plan.name), body: { preconditions: { uid, resourceVersion } },
    }, opts)));
  }

  private async ensurePolicies(name: string, signal: AbortSignal) {
    for (const body of sandboxNetworkPolicies(this.options, name)) {
      const location = this.location(body.metadata!.name!);
      const stamp = digest(body.spec);
      body.metadata!.annotations = { [SPEC]: stamp };
      const { resource } = await this.createOrRead<Kubernetes.V1NetworkPolicy>(
        () => this.api(signal, ({ network }, opts) => network.createNamespacedNetworkPolicy({ namespace: location.namespace, body }, opts)),
        () => this.read(() => this.api(signal, ({ network }, opts) => network.readNamespacedNetworkPolicy(location, opts))));
      if (resource.metadata?.deletionTimestamp || resource.metadata?.labels?.[DEPLOYMENT] !== this.options.deployment ||
          resource.metadata?.labels?.[SCOPE] !== name || resource.metadata?.annotations?.[SPEC] !== stamp) throw new SandboxUnavailableError("egress_firewall_required");
    }
  }

  private token(uid: string, purpose = "computer") {
    return createHmac("sha256", this.options.masterKey).update(JSON.stringify(["ownbot.kubernetes.v1", this.options.namespace, this.options.deployment, uid, purpose])).digest("hex");
  }

  private target(pod: Pod): Target {
    const { metadata, status: podStatus } = pod;
    const uid = metadata?.uid;
    const host = podStatus?.podIP;
    if (!uid || !metadata?.name || !host || !isIPv4(host) || !ready(pod)) throw new SandboxUnavailableError();
    const version = metadata.annotations?.[VERSION];
    return {
      generation: Number(metadata.labels?.[GENERATION]), providerRef: metadata.name, fresh: false,
      sessionCapacity: this.options.sessionCapacity, endpoint: { host, port: COMPUTER_PORT }, token: this.token(uid), webAccess: false, specHash: metadata.annotations?.[SPEC] ?? "",
      ...(version ? { agentVersion: version } : {}),
    };
  }

  protected known(computer: ComputerRef) {
    const target = this.computers.get(computer.providerRef);
    if (!target || computer.kind !== this.kind || target.generation !== computer.generation) throw new SandboxUnavailableError();
    return target;
  }

  private async activity(pod: Pod, signal: AbortSignal, includeControl = true) {
    if (!ready(pod)) return false;
    const target = this.target(pod);
    const response = await this.fetch(`http://${target.endpoint.host}:${COMPUTER_PORT}/jobs/activity`, {
      headers: { authorization: "Bearer " + target.token }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    const body = this.json(await readBounded(response, 4096)) as { active?: unknown; screenControl?: unknown } | null;
    if (!response.ok || typeof body?.active !== "boolean") throw new SandboxUnavailableError();
    return body.active || (includeControl && body.screenControl === true);
  }

  private async cleanupAttempt(name: string, attempt: string, request: ProvisionRequest) {
    // A timed out create may have reached Kubernetes. Only remove objects stamped by this attempt.
    const signal = AbortSignal.timeout(REQUEST_MS);
    for (const [podName, component] of [[name, "ownbot-computer"], [name + "-proxy", "ownbot-egress-proxy"]] as const) {
      const pod = await this.pod(podName, signal);
      if (pod?.metadata?.annotations?.[ATTEMPT] !== attempt) continue;
      this.owned(pod, request, name, component);
      await this.deletePod(pod, signal);
    }
  }

  async provision(request: ProvisionRequest, _permit: unknown, context: SandboxContext): Promise<ComputerRef> {
    if (request.botId !== context.botId || !/^[0-9a-f-]{36}$/.test(request.botId) || !/^[0-9a-f]{64}$/.test(request.ownerKey) ||
        !Number.isSafeInteger(request.generation) || request.generation < 1 || !Number.isSafeInteger(request.fence) || request.fence < 0 ||
        (request.profile === "agent" && !request.agentProvider) ||
        (request.modelGateway && !ModelGatewayProviderSchema.safeParse(request.agentProvider).success)) {
      throw new SandboxUnavailableError();
    }
    const { teamKey } = request;
    if (teamKey || request.teamShared) {
      if (!teamKey || !request.teamShared || request.requiredRuntime !== "owner" || request.sharedWorkspace ||
          request.personalProviderHome || (request.agentProvider && !request.modelGateway) ||
          request.ownerKey !== computerOwnerKey(this.options.deployment, context.userId, request.botId) ||
          teamKey !== teamComputerKey(this.options.deployment, context.userId)) throw new SandboxUnavailableError("provider_private_only");
    }
    const name = computerName(this.options.deployment, request.ownerKey, request.botId);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(this.options.readyTimeoutMs)]);
    const attempt = randomUUID();
    let creating = false;
    try {
      const base = { name, scope: request.ownerKey, kind: "workspace" as const };
      const state = workspaceState(await this.readClaim(base, signal));
      if ((state.heldUntil ?? 0) > Date.now() || request.fence < state.fence ||
          (request.fence === state.fence && request.generation <= state.generation)) throw new SandboxInUseError();
      const workspace = state.selected ? { ...base, name: `${name}-${state.selected}` } : base;
      const current = await this.pod(name, signal);
      const annotations = current && this.owned(current, request, name, "ownbot-computer").annotations;
      const generation = Number(current?.metadata?.labels?.[GENERATION]);
      const expectedRuntime = runtimeClass(this.options, request.requiredRuntime);
      const canRetain = current && !terminal(current) && generation === request.generation && current.spec?.runtimeClassName === expectedRuntime;
      const release = request.agentProvider && this.options.providers[request.agentProvider];
      if (request.agentProvider && (!release || (request.agentVersion && request.agentVersion !== release.version))) {
        throw new SandboxUnavailableError("provider_not_installed");
      }
      const skills = skillSnapshot(request);
      const home = homeClaim(this.options, name, request, context.userId);
      const egress = EgressPolicySchema.parse({
        revision: request.egress.revision,
        hosts: request.egress.mode === "open" ? [] : [...new Set([...request.egress.hosts, ...(release && !request.modelGateway ? release.hosts : [])])].sort(),
        ...(request.egress.mode === "open" ? { mode: "open" } : {}),
      });
      const fingerprint = digest(expectedRuntime, this.options.computerImage, this.options.proxyImage, this.options.screen, this.options.excludedCidrs,
        this.options.dns, this.options.sessionCapacity, this.options.podLabels, this.options.podAnnotations, this.options.cpuLimit, this.options.memoryLimit, egress, release, home, teamKey, skills?.digest, state.selected);
      const proxy = await this.pod(name + "-proxy", signal);
      const proxyMetadata = proxy && this.owned(proxy, request, name, "ownbot-egress-proxy");
      if (generation > request.generation || (generation === request.generation && (
        Number(annotations?.[FENCE]) > request.fence || Number(annotations?.[REVISION]) > egress.revision
      )) || (proxy && Number(proxy.metadata?.labels?.[GENERATION]) > request.generation) ||
        (proxy && Number(proxy.metadata?.labels?.[GENERATION]) === request.generation && (
          Number(proxyMetadata?.annotations?.[FENCE]) > request.fence || Number(proxyMetadata?.annotations?.[REVISION]) > egress.revision
        ))) throw new SandboxInUseError();
      const joinCompatible = request.join && !request.agentProvider && request.profile === undefined &&
        current?.metadata?.annotations?.["ownbot.io/bot-egress"] === digest(request.egress) &&
        current?.metadata?.annotations?.["ownbot.io/team"] === teamKey;
      if (canRetain && proxy && ready(proxy) && !terminal(proxy) && proxyMetadata?.uid === annotations?.[PROXY_UID] &&
          (annotations?.[SPEC] === fingerprint || joinCompatible)) {
        await this.ensurePolicies(name, signal);
        return this.remember(await this.waitForPod(name, signal, (pod) => pod.metadata?.uid === current.metadata?.uid && Boolean(ready(pod))), request, false);
      }
      if (request.join || (canRetain && await this.activity(current, signal))) throw new SandboxInUseError();
      if (current) await this.deletePod(current, signal);
      if (proxy) await this.deletePod(proxy, signal);

      await this.ensurePolicies(name, signal);
      if (state.selected) {
        if (!await this.readClaim(workspace, signal)) throw new SandboxUnavailableError("backup_failed");
      } else await this.ensureClaim(workspace, signal);
      if (home) await this.ensureClaim(home, signal);
      const team = teamKey && { name: "ownbot-team-" + teamKey.slice(0, 44), scope: teamKey, kind: "team" as const };
      if (team) await this.ensureClaim(team, signal);
      if (this.options.screen) await this.ensureClaim({ name: name + "-desktop", scope: request.ownerKey, kind: "desktop" }, signal);
      const labels = { [SCOPE]: name, [DEPLOYMENT]: this.options.deployment, [BOT]: request.botId, [GENERATION]: String(request.generation) };
      const stamp = { [OWNER]: request.ownerKey, [FENCE]: String(request.fence), [REVISION]: String(egress.revision), [SPEC]: fingerprint, [ATTEMPT]: attempt,
        "ownbot.io/bot-egress": digest(request.egress), ...(teamKey ? { "ownbot.io/team": teamKey } : {}), ...(release ? { [VERSION]: release.version } : {}) };
      creating = true;
      const createdProxy = await this.createPod(proxyPod(this.options, name, labels, stamp, egress), signal);
      const uid = this.owned(createdProxy, request, name, "ownbot-egress-proxy").uid!;
      const runningProxy = await this.waitForPod(name + "-proxy", signal, (pod) => pod.metadata?.uid === uid && Boolean(ready(pod)));
      const ip = runningProxy.status?.podIP;
      if (!ip || !isIPv4(ip)) throw new SandboxUnavailableError();
      const body = computerPod(this.options, name, labels, { ...stamp, [PROXY_UID]: uid }, request, ip, home, team || undefined, workspace.name);
      const maps = skills ? mountSkillSnapshot(body, skills, `ownbot-skill-${attempt}`) : [];
      const created = await this.createPod(body, signal);
      const podUid = this.owned(created, request, name, "ownbot-computer").uid!;
      for (const map of maps) {
        map.metadata!.ownerReferences = [{ apiVersion: "v1", kind: "Pod", name, uid: podUid }];
        await this.api(signal, ({ core }, opts) => core.createNamespacedConfigMap({ namespace: this.options.namespace, body: map }, opts));
      }
      await this.waitForPod(name, signal, (pod) => pod.metadata?.uid === podUid &&
        Boolean(pod.status?.containerStatuses?.find((entry) => entry.name === "computer")?.state?.running));
      const closeBootstrap = await this.bootstrap(name, this.token(podUid), signal);
      try {
        const pod = await this.waitForPod(name, signal, (p) => p.metadata?.uid === podUid && Boolean(ready(p)));
        return this.remember(pod, request, true);
      } finally {
        closeBootstrap();
      }
    } catch (error) {
      if (creating) await this.cleanupAttempt(name, attempt, request).catch(() => {});
      context.signal.throwIfAborted();
      if (error instanceof SandboxInUseError || error instanceof SandboxUnavailableError) throw error;
      if (status(error, 409)) throw new SandboxInUseError();
      throw new SandboxUnavailableError();
    }
  }

  private createPod(body: Pod, signal: AbortSignal) {
    return this.api(signal, ({ core }, opts) => core.createNamespacedPod({ namespace: this.options.namespace, body }, opts));
  }

  private async bootstrap(name: string, token: string, signal: AbortSignal) {
    const stdin = Readable.from([token + "\n"]);
    const setup = this.clients().then(({ attach }) => {
      signal.throwIfAborted();
      return attach.attach(this.options.namespace, name, "computer", null, null, stdin, false);
    });
    const connection = await bounded(setup, signal).catch((error: unknown) => {
      stdin.destroy();
      void setup.then((socket) => socket.close(), () => {});
      throw error;
    });
    const detach = () => signal.removeEventListener("abort", close);
    const close = () => {
      detach();
      stdin.destroy();
      connection.close();
    };
    // The SDK starts pumping stdin before returning the WebSocket. Never close it before delivery.
    signal.addEventListener("abort", close, { once: true });
    connection.addEventListener("close", detach, { once: true });
    if (signal.aborted) close();
    return close;
  }

  private remember(pod: Pod, request: ProvisionRequest, fresh: boolean): ComputerRef {
    const target = this.target(pod);
    this.computers.set(target.providerRef, target);
    return { id: "", providerRef: target.providerRef, botId: request.botId, kind: this.kind, generation: request.generation, fresh, sessionCapacity: target.sessionCapacity,
      ...(target.agentVersion ? { agentVersion: target.agentVersion } : {}) };
  }

  override async prepare(computer: ComputerRef, _permit: unknown, context: SandboxContext) {
    await this.checkHealth(computer, context, true);
  }

  async screenTarget(scope: { ownerKey: string; botId: string; generation: number; instance?: string; userId?: string }, signal: AbortSignal, desktop: false | "start" | "attached" = false) {
    try {
      if (scope.userId && scope.ownerKey !== computerOwnerKey(this.options.deployment, scope.userId, scope.botId)) return;
      const name = computerName(this.options.deployment, scope.ownerKey, scope.botId);
      const pod = await this.pod(name, signal);
      if (!pod || terminal(pod) || !ready(pod)) return;
      const metadata = this.owned(pod, scope, name, "ownbot-computer");
      if (metadata.labels?.[GENERATION] !== String(scope.generation) || (scope.instance && scope.instance !== digest(metadata.uid))) return;
      const instance = metadata.uid!;
      const target = this.target(pod);
      const origin = `http://${target.endpoint.host}:${COMPUTER_PORT}`;
      const authorization = "Bearer " + target.token;
      if (desktop) {
        if (!this.options.screen) return;
        if (desktop === "attached") {
          const response = await this.fetch(new URL("/health", origin), { redirect: "error", signal });
          const health = ComputerHealthSchema.safeParse(this.json(await readBounded(response, 4096)));
          if (!response.ok || !health.success || !health.data.desktop) return;
          return { instance: digest(instance), origin, authorization };
        }
        let pending = this.desktops.get(instance);
        if (!pending) {
          pending = this.startDesktop(name, instance, target.token, origin, signal).catch(() => false)
            .finally(() => this.desktops.delete(instance));
          this.desktops.set(instance, pending);
        }
        if (!await pending) return;
      }
      return { instance: digest(instance), origin, authorization };
    } catch { return; }
  }

  async screenControl(
    scope: { userId: string; ownerKey: string; botId: string; generation: number; instance: string; sessionId: string; expiresAt: number },
    action: "acquire" | "release" | "renew", signal: AbortSignal,
  ) {
    const endpoint = await this.screenTarget(scope, signal, action === "acquire" ? "start" : "attached");
    if (!endpoint) return;
    const response = await this.fetch(new URL("/v1/screen/control-lease", endpoint.origin), {
      method: "POST", redirect: "error", signal,
      headers: { authorization: endpoint.authorization, "content-type": "application/json" },
      body: JSON.stringify({ action, id: scope.sessionId, expiresAt: scope.expiresAt }),
    }).catch(() => undefined);
    await response?.body?.cancel().catch(() => {});
    if (response?.ok) return { instance: endpoint.instance };
  }

  desktop(computer: ComputerRef, dispatch: DesktopDispatch, _permit: unknown, context: SandboxContext) {
    if (dispatch.command === "takeover") throw new SandboxUnavailableError("kubernetes_takeover_unavailable");
    return this.dispatchDesktop(computer, dispatch, context, async (path, envelope, timeout) => {
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeout)]);
      const ownerKey = computerOwnerKey(this.options.deployment, context.userId, computer.botId);
      const endpoint = await this.screenTarget({ ...computer, ownerKey }, signal, "start");
      if (!endpoint || endpoint.authorization !== "Bearer " + this.known(computer).token) throw new SandboxUnavailableError();
      return this.fetch(new URL("/" + path, endpoint.origin), {
        method: "POST", redirect: "error", signal,
        headers: { authorization: endpoint.authorization, "content-type": "application/json" }, body: JSON.stringify(envelope),
      }).catch(() => { throw new SandboxUnavailableError(); });
    });
  }

  private async startDesktop(name: string, uid: string, token: string, origin: string, signal: AbortSignal) {
    const health = await this.fetch(new URL("/health", origin), { redirect: "error", signal });
    const current = ComputerHealthSchema.safeParse(this.json(await readBounded(health, 4096)));
    if (health.ok && current.success && current.data.desktop) return true;
    const stdin = Readable.from([`${desktopKey(token)}\n${this.token(uid, "desktop-close")}\n`]);
    let socket: ExecSocket | undefined;
    const connecting = this.clients().then(({ exec }) => exec.exec(
      this.options.namespace, name, "desktop", ["/usr/local/bin/ownbot-desktop"], null, null, stdin, false,
    ));
    try {
      socket = await bounded(connecting, signal);
      socket.addEventListener("error", () => socket?.close(), { once: true });
      const response = await this.fetch(new URL("/v1/desktop/attach", origin), {
        method: "POST", headers: { authorization: "Bearer " + token }, signal, redirect: "error",
      });
      await response.body?.cancel();
      if (response.ok) return true;
    } catch { /* The desktop is unavailable. */ }
    stdin.destroy();
    void connecting.then((connection) => connection.close(), () => {});
    return false;
  }

  private async closeDesktop(pod: Pod, caller: AbortSignal) {
    if (!this.options.screen || !ready(pod)) return;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(8_000)]);
    const target = this.target(pod);
    const response = await this.fetch(`http://${target.endpoint.host}:${COMPUTER_PORT}/health`, { redirect: "error", signal });
    const health = ComputerHealthSchema.safeParse(this.json(await readBounded(response, 4096)));
    if (!response.ok || !health.success || !health.data.desktop) return;
    await this.fetch(`http://${target.endpoint.host}:${COMPUTER_PORT}/v1/screen/control-lease`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + target.token, "content-type": "application/json" },
      body: JSON.stringify({ action: "release" }),
    }).then((result) => result.body?.cancel()).catch(() => {});
    const stdin = Readable.from([this.token(pod.metadata!.uid!, "desktop-close") + "\n"]);
    const command = ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning",
      "/opt/ownbot/apps/agent-computer/src/close-desktop.ts", String(target.generation)];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const connection = this.clients().then(({ exec }) => {
      signal.throwIfAborted();
      return exec.exec(this.options.namespace, target.providerRef, "desktop", command, null, null, stdin, false, finish);
    });
    try {
      const socket = await bounded(connection, signal);
      socket.addEventListener("close", finish, { once: true });
      socket.addEventListener("error", finish, { once: true });
      await bounded(finished, signal);
    } finally {
      stdin.destroy();
      void connection.then((socket) => socket.close(), () => {});
    }
  }

  async startCommandJob(computer: ComputerRef, request: CommandRequest, _permit: unknown, context: SandboxContext) {
    return this.call(computer, "/jobs/start", { ...request }, CommandJobStatusSchema, context);
  }

  async commandJob(botId: string, request: SupervisorJobRequest, _permit: unknown, caller: AbortSignal) {
    const parsed = SupervisorJobRequestSchema.safeParse(request);
    if (!parsed.success) throw new SandboxRequestError("not_found");
    const { ownerKey, generation, fence, authority, jobId, action } = parsed.data;
    if (authority.botId !== botId || ownerKey !== computerOwnerKey(this.options.deployment, authority.userId, botId) ||
        authority.generation !== generation || authority.fence !== fence || authority.expiresAt <= Date.now() ||
        !jobId.startsWith(`${generation}.`)) throw new SandboxRequestError("not_found");
    const signal = AbortSignal.any([caller, AbortSignal.timeout(REQUEST_MS)]);
    const name = computerName(this.options.deployment, ownerKey, botId);
    try {
      const state = workspaceState(await this.readClaim({ name, scope: ownerKey, kind: "workspace" }, signal));
      if ((state.heldUntil ?? 0) > Date.now() || state.fence > fence || state.generation > generation) {
        throw new SandboxRequestError("not_found");
      }
      const pod = await this.pod(name, signal);
      if (!pod || terminal(pod) || !ready(pod)) throw new SandboxRequestError("not_found");
      const metadata = this.owned(pod, { ownerKey, botId }, name, "ownbot-computer");
      if (metadata.labels?.[GENERATION] !== String(generation) || Number(metadata.annotations?.[FENCE]) > fence) {
        throw new SandboxRequestError("not_found");
      }
      const { token, endpoint } = this.target(pod);
      const response = await this.fetch(`http://${endpoint.host}:${endpoint.port}/jobs/${action}`, {
        method: "POST", redirect: "error", signal,
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ jobId, authority, signature: signAuthority(token, authority) }),
      });
      if (response.status === 403 || response.status === 404 || response.status === 409) {
        await response.body?.cancel();
        throw new SandboxRequestError("not_found");
      }
      if (!response.ok) return this.refusal(response);
      const result = CommandJobStatusSchema.safeParse(this.json(await readBounded(response, RESPONSE_MAX_BYTES)));
      if (!result.success || result.data.jobId !== jobId) throw new SandboxUnavailableError();
      return result.data;
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof SandboxRequestError) throw error;
      throw new SandboxUnavailableError();
    }
  }

  private async runWorkspaceHelper(
    base: string, claim: string, input: Parameters<typeof workspaceHelper>[4], command: string[], maxBytes: number, signal: AbortSignal,
  ) {
    const name = "ownbot-workspace-" + randomUUID();
    const requested = workspaceHelper(this.options, base, name, claim, input);
    let uid: string | undefined;
    const output: Buffer[] = [];
    let size = 0;
    let finish!: (status: Kubernetes.V1Status) => void;
    const complete = new Promise<Kubernetes.V1Status>((resolve) => { finish = resolve; });
    const stdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size <= maxBytes) output.push(chunk);
        callback();
      },
    });
    let connecting: Promise<ExecSocket> | undefined;
    try {
      uid = (await this.createPod(requested, signal)).metadata?.uid;
      if (!uid) throw new SandboxUnavailableError("backup_failed");
      await this.waitForPod(name, signal, (pod) => pod.metadata?.uid === uid && Boolean(ready(pod)));
      connecting = this.clients().then(({ exec }) => {
        signal.throwIfAborted();
        return exec.exec(this.options.namespace, name, "workspace", command, stdout, null, null, false, finish);
      });
      const socket = await bounded(connecting, signal);
      const closed = () => finish({ status: "Failure" });
      socket.addEventListener("close", closed, { once: true });
      socket.addEventListener("error", closed, { once: true });
      const result = await bounded(complete, signal);
      if (size > maxBytes) throw new SandboxRequestError("too_large");
      if (result.status !== "Success") {
        const exitCode = result.details?.causes?.find(({ reason }) => reason === "ExitCode")?.message;
        if (exitCode === "2" && input.readOnly) throw new SandboxRequestError("not_found");
        if (exitCode === "3" && input.readOnly) throw new SandboxRequestError("too_large");
        if (exitCode === "4" && !input.readOnly) throw new SandboxRequestError("insufficient_space");
        throw new SandboxUnavailableError("backup_failed");
      }
      return Buffer.concat(output);
    } finally {
      stdout.destroy();
      void connecting?.then((socket) => socket.close(), () => {});
      const cleanup = AbortSignal.timeout(5_000);
      const pod = await this.pod(name, cleanup).catch(() => undefined);
      // The unique helper name is assigned before creation, so a lost create response can still be cleaned up.
      if (pod && (uid ? pod.metadata?.uid === uid : pod.metadata?.labels?.[COMPONENT] === "ownbot-workspace-helper" &&
          pod.metadata.labels[DEPLOYMENT] === this.options.deployment && pod.metadata.labels[SCOPE] === base)) {
        await this.deletePod(pod, cleanup).catch(() => {});
      }
    }
  }

  private async workspaceHold(pod: Pod, id: string, action: "hold" | "release", signal: AbortSignal) {
    const { endpoint, token } = this.target(pod);
    const response = await this.fetch(`http://${endpoint.host}:${endpoint.port}/v1/workspace/maintenance`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ id, action }),
    });
    await response.body?.cancel();
    if (response.status === 409) throw new SandboxInUseError();
    if (!response.ok) throw new SandboxUnavailableError("backup_failed");
  }

  async workspaceOperation(botId: string, unparsed: WorkspaceRequest, caller: AbortSignal): Promise<Response> {
    const parsed = WorkspaceRequestSchema.safeParse(unparsed);
    if (!parsed.success || !/^[0-9a-f-]{36}$/.test(botId)) throw new SandboxRequestError("not_found");
    const request = parsed.data;
    const { ownerKey, generation, fence, operation } = request;
    const base = { name: computerName(this.options.deployment, ownerKey, botId), scope: ownerKey, kind: "workspace" as const };
    const signal = AbortSignal.any([caller, AbortSignal.timeout(WORKSPACE_OPERATION_TIMEOUT_MS)]);
    try {
      const claim = await this.readClaim(base, signal);
      const state = workspaceState(claim);
      const current = await this.pod(base.name, signal);
      const metadata = current && this.owned(current, { botId, ownerKey }, base.name, "ownbot-computer");
      if (Number(metadata?.labels?.[GENERATION]) > generation || Number(metadata?.annotations?.[FENCE]) > fence ||
          state.fence > fence || state.generation > generation) throw new SandboxInUseError();
      if (operation.action === "revisions") return Response.json(state.revisions);
      const plan = (id: string) => ({ ...base, name: `${base.name}-${id}` });
      const workspace = state.selected ? plan(state.selected) : base;
      if (operation.action === "list" || operation.action === "preview") {
        if ((current && !terminal(current)) || (state.heldUntil ?? 0) > Date.now()) throw new SandboxInUseError();
        if (!claim || (state.selected && !await this.readClaim(workspace, signal))) throw new SandboxRequestError("not_found");
        const bytes = await this.runWorkspaceHelper(base.name, workspace.name, { readOnly: true }, [
          "/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/ownbot/apps/agent-computer/src/workspace-read.ts",
          operation.action, operation.path,
        ], operation.action === "list" ? 64 * 1024 : WORKSPACE_PREVIEW_MAX_BYTES, signal);
        if (operation.action === "list") return Response.json(OwnerFileListSchema.parse(this.json(bytes.toString("utf8"))));
        return new Response(new Uint8Array(bytes), { headers: { "content-length": String(bytes.length), "content-type": "application/octet-stream" } });
      }

      if ((state.heldUntil ?? 0) > Date.now() || (state.fence === fence && state.generation >= generation) ||
          (current && !terminal(current) && await this.activity(current, signal))) throw new SandboxInUseError();
      const revision = operation.action === "recover" ? (operation.revision ?? state.revisions[0]?.id) : undefined;
      if (operation.action === "recover" && (!revision || !state.revisions.some(({ id }) => id === revision) ||
          !await this.readClaim(plan(revision), signal))) throw new SandboxRequestError("not_found");
      if (state.selected && !await this.readClaim(workspace, signal)) throw new SandboxUnavailableError("backup_failed");
      const held = { ...state, generation, fence, heldUntil: Date.now() + WORKSPACE_OPERATION_TIMEOUT_MS };
      const reserved = await this.writeWorkspaceState(claim ?? await this.ensureClaim(base, signal), held, signal);
      const replacement = operation.action === "update" ? undefined : randomUUID();
      const backup = claim ? randomUUID() : undefined;
      const maintenanceId = randomUUID();
      const live = current && !terminal(current) ? current : undefined;
      let stopping = false;
      let publishing = false;
      try {
        if (live) await this.workspaceHold(live, maintenanceId, "hold", signal);
        if (replacement) {
          const target = await this.ensureClaim(plan(replacement), signal);
          if (revision) await this.runWorkspaceHelper(base.name, target.metadata!.name!, { readOnly: false, source: plan(revision).name }, copyWorkspaceCommand, 0, signal);
        }
        if (backup) {
          await this.ensureClaim(plan(backup), signal);
          await this.runWorkspaceHelper(base.name, plan(backup).name, {
            readOnly: false, source: workspace.name, nodeName: current && !terminal(current) ? current.spec?.nodeName : undefined,
          }, copyWorkspaceCommand, 0, signal);
        }
        stopping = true;
        await this.stop({ botId, providerRef: base.name, generation }, { ownerKey, fence, graceful: true }, signal, false);
        if (await this.pod(base.name, signal)) throw new SandboxInUseError();
        const revisions = backup ? [{ id: backup, savedAt: new Date().toISOString() }, ...state.revisions] : state.revisions;
        publishing = true;
        await this.writeWorkspaceState(reserved, {
          generation, fence, selected: replacement ?? state.selected, revisions: revisions.slice(0, 5),
        }, signal);
        const cleanup = AbortSignal.timeout(5_000);
        await Promise.allSettled([
          ...(replacement && state.selected ? [this.removeClaim(plan(state.selected), cleanup)] : []),
          ...revisions.slice(5).map(({ id }) => this.removeClaim(plan(id), cleanup)),
        ]);
        return Response.json({ ok: true });
      } catch (error) {
        const cleanup = AbortSignal.timeout(5_000);
        // A failed response may arrive after publication. Keep claims until the pointer is known.
        if (live) await this.workspaceHold(live, maintenanceId, "release", cleanup).catch(() => {});
        if (!publishing) {
          await this.writeWorkspaceState(reserved, state, cleanup).catch(() => {});
          await Promise.allSettled([replacement, backup].flatMap((id) => id ? [this.removeClaim(plan(id), cleanup)] : []));
        }
        if (publishing || (stopping && !(error instanceof SandboxInUseError))) throw new SandboxUnavailableError();
        throw error;
      }
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof SandboxInUseError || error instanceof SandboxRequestError || error instanceof SandboxUnavailableError) throw error;
      if (status(error, 409)) throw new SandboxInUseError();
      throw new SandboxUnavailableError("backup_failed");
    }
  }

  async exitedComputers(signal: AbortSignal) {
    try {
      const entries: Array<{ providerRef: string; botId: string; generation: number }> = [];
      let cursor: string | undefined;
      do {
        const page: Kubernetes.V1PodList = await this.api(signal, ({ core }, opts) => core.listNamespacedPod({
          namespace: this.options.namespace, labelSelector: `${DEPLOYMENT}=${this.options.deployment},${COMPONENT}=ownbot-computer`,
          limit: INVENTORY_PAGE_SIZE, _continue: cursor,
        }, opts));
        for (const pod of page.items) {
          const botId = pod.metadata?.labels?.[BOT];
          const providerRef = pod.metadata?.name;
          const generation = Number(pod.metadata?.labels?.[GENERATION]);
          if (terminal(pod) && botId && providerRef && Number.isSafeInteger(generation) && generation > 0) entries.push({ providerRef, botId, generation });
        }
        cursor = page.metadata?._continue;
      } while (cursor);
      return entries;
    } catch {
      signal.throwIfAborted();
      throw new SandboxUnavailableError();
    }
  }

  private async checkpointStoppedWorkspace(name: string, ownerKey: string, generation: number, fence: number, signal: AbortSignal) {
    const base = { name, scope: ownerKey, kind: "workspace" as const };
    const claim = await this.readClaim(base, signal);
    if (!claim) return;
    const state = workspaceState(claim);
    if ((state.heldUntil ?? 0) > Date.now() || state.fence > fence || state.generation > generation) return;
    const id = randomUUID();
    const snapshot = (revision: string) => ({ ...base, name: `${name}-${revision}` });
    const reserved = await this.writeWorkspaceState(claim, { ...state, heldUntil: Date.now() + 15_000 }, signal);
    let publishing = false;
    try {
      await this.ensureClaim(snapshot(id), signal);
      await this.runWorkspaceHelper(name, snapshot(id).name, {
        readOnly: false, source: state.selected ? snapshot(state.selected).name : name,
      }, copyWorkspaceCommand, 0, signal);
      publishing = true;
      const revisions = [{ id, savedAt: new Date().toISOString() }, ...state.revisions];
      await this.writeWorkspaceState(reserved, { ...state, revisions: revisions.slice(0, 5) }, signal);
      await Promise.allSettled(revisions.slice(5).map(({ id: revision }) => this.removeClaim(snapshot(revision), signal)));
    } catch (error) {
      const cleanup = AbortSignal.timeout(3_000);
      if (!publishing) {
        await this.writeWorkspaceState(reserved, state, cleanup).catch(() => {});
        await this.removeClaim(snapshot(id), cleanup).catch(() => {});
      }
      throw error;
    }
  }

  async stop(computer: Pick<ComputerRef, "botId" | "providerRef" | "generation">, request: Omit<StopRequest, "generation">, caller: AbortSignal, checkpoint = true) {
    const name = computerName(this.options.deployment, request.ownerKey, computer.botId);
    if (computer.providerRef && computer.providerRef !== name) throw new SandboxUnavailableError();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(25_000)]);
    try {
      const base = { name, scope: request.ownerKey, kind: "workspace" as const };
      const claim = await this.readClaim(base, signal);
      const state = workspaceState(claim);
      if (state.fence > request.fence || state.generation > computer.generation) return;
      if (checkpoint && claim && (state.heldUntil ?? 0) > Date.now()) {
        if (!request.revoke || request.fence <= state.fence) throw new SandboxInUseError();
        await this.writeWorkspaceState(claim, {
          ...state, fence: request.fence, generation: computer.generation, heldUntil: undefined,
        }, signal);
      }
      for (const [podName, component] of [[name, "ownbot-computer"], [name + "-proxy", "ownbot-egress-proxy"]] as const) {
        const pod = await this.pod(podName, signal);
        if (!pod) continue;
        const metadata = this.owned(pod, { ownerKey: request.ownerKey, botId: computer.botId }, name, component);
        const generation = Number(metadata.labels?.[GENERATION]);
        if (generation > computer.generation || (generation === computer.generation && Number(metadata.annotations?.[FENCE]) > request.fence)) return;
        if (component === "ownbot-computer") {
          if (request.ifExited && !terminal(pod)) throw new SandboxInUseError();
          if (request.graceful && !request.revoke && !terminal(pod)) {
            if (await this.activity(pod, signal, request.activity !== "owner")) throw new SandboxInUseError();
            await this.closeDesktop(pod, signal).catch(() => {});
          }
        }
        await this.deletePod(pod, signal);
      }
      this.computers.delete(name);
      if (checkpoint && request.graceful && !request.revoke && !caller.aborted) {
        await this.checkpointStoppedWorkspace(name, request.ownerKey, computer.generation, request.fence,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(() => {
          logEvent({ event: "supervisor.workspace_backup_failed", botId: computer.botId, generation: computer.generation });
        });
      }
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof SandboxInUseError || status(error, 409)) throw new SandboxInUseError();
      throw new SandboxUnavailableError();
    }
  }
}
