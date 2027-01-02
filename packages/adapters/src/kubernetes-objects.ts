// Kubernetes object access shared by the sandbox provider and provider sign-in (adapted from Rakazo, Apache-2.0).
import { setTimeout as delay } from "node:timers/promises";
import type * as Kubernetes from "@kubernetes/client-node";
import { SandboxInUseError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import type { KubernetesSandboxOptions } from "./kubernetes-settings.ts";
import { DEPLOYMENT, SCOPE, SPEC, digest, persistentClaim, sandboxNetworkPolicies, type ClaimPlan, type PolicyClient } from "./kubernetes-resources.ts";

export const REQUEST_MS = 10_000;
type Pod = Kubernetes.V1Pod;
type KubeObject = { metadata?: Kubernetes.V1ObjectMeta };

export interface KubernetesSandboxSdk {
  core: Pick<Kubernetes.CoreV1Api, "createNamespacedPod" | "readNamespacedPod" | "listNamespacedPod" | "deleteNamespacedPod"
    | "createNamespacedPersistentVolumeClaim" | "readNamespacedPersistentVolumeClaim" | "replaceNamespacedPersistentVolumeClaim"
    | "deleteNamespacedPersistentVolumeClaim" | "createNamespacedConfigMap">;
  network: Pick<Kubernetes.NetworkingV1Api, "createNamespacedNetworkPolicy" | "readNamespacedNetworkPolicy">;
  attach: Pick<Kubernetes.Attach, "attach">;
  exec: Pick<Kubernetes.Exec, "exec">;
}
export type ExecSocket = Awaited<ReturnType<KubernetesSandboxSdk["exec"]["exec"]>>;

let kubernetesModule: Promise<typeof Kubernetes> | undefined;
export const loadKubernetes = () => kubernetesModule ??= import("@kubernetes/client-node");

export function status(error: unknown, code: number) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function terminal(pod: Pod) {
  return pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded" || Boolean(pod.metadata?.deletionTimestamp);
}

export function ready(pod: Pod) {
  return !!pod.status?.podIP && pod.status.phase === "Running" && pod.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True");
}

export function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export class KubernetesObjects {
  private clientsValue?: Promise<KubernetesSandboxSdk>;

  constructor(private readonly options: KubernetesSandboxOptions, sdk?: KubernetesSandboxSdk) {
    if (sdk) this.clientsValue = Promise.resolve(sdk);
  }

  clients() {
    return this.clientsValue ??= loadKubernetes().then(({ KubeConfig, CoreV1Api, NetworkingV1Api, Attach, Exec }) => {
      const config = new KubeConfig();
      config.loadFromDefault();
      return { core: config.makeApiClient(CoreV1Api), network: config.makeApiClient(NetworkingV1Api), attach: new Attach(config), exec: new Exec(config) };
    });
  }

  async api<T>(signal: AbortSignal, call: (sdk: KubernetesSandboxSdk, options: Kubernetes.ConfigurationOptions) => Promise<T>) {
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

  location(name: string) {
    return { name, namespace: this.options.namespace };
  }

  async read<T>(call: () => Promise<T>) {
    try { return await call(); } catch (error) {
      if (!status(error, 404)) throw error;
    }
  }

  pod(name: string, signal: AbortSignal): Promise<Pod | undefined> {
    return this.read(() => this.api<Pod>(signal, ({ core }, opts) => core.readNamespacedPod(this.location(name), opts)));
  }

  async waitForPod(name: string, signal: AbortSignal, accept: (pod: Pod) => boolean): Promise<Pod> {
    for (;;) {
      const pod = await this.pod(name, signal);
      if (!pod || terminal(pod)) throw new SandboxUnavailableError();
      if (accept(pod)) return pod;
      await delay(500, undefined, { signal });
    }
  }

  async deletePod(pod: Pod, signal: AbortSignal) {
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

  async createOrRead<T extends KubeObject>(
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

  async ensureClaim(plan: ClaimPlan, signal: AbortSignal) {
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

  async readClaim(plan: ClaimPlan, signal: AbortSignal) {
    const claim = await this.read(() => this.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(this.location(plan.name), opts)));
    if (claim) this.checkClaim(claim, plan);
    return claim;
  }

  /** Sets (or removes) one annotation of a claim, refusing with SandboxInUseError when it changed since `claim` was read. */
  async annotateClaim(claim: Kubernetes.V1PersistentVolumeClaim, key: string, value: string | undefined, signal: AbortSignal) {
    const { uid, name, annotations } = claim.metadata ?? {};
    if (!uid || !name) throw new SandboxUnavailableError();
    const location = this.location(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      // The binder can update status and resourceVersion independently of the annotation.
      const resource = await this.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(location, opts));
      const metadata = resource.metadata;
      if (!metadata?.resourceVersion || metadata.uid !== uid || metadata.deletionTimestamp ||
          metadata.annotations?.[key] !== annotations?.[key]) throw new SandboxInUseError();
      const { status: _status, ...body } = resource;
      const { [key]: _previous, ...others } = metadata.annotations ?? {};
      body.metadata = { ...metadata, annotations: value === undefined ? others : { ...others, [key]: value } };
      try {
        return await this.api(signal, ({ core }, opts) => core.replaceNamespacedPersistentVolumeClaim({ ...location, body }, opts));
      } catch (error) {
        if (!status(error, 409)) throw error;
      }
    }
    throw new SandboxInUseError();
  }

  async removeClaim(plan: ClaimPlan, signal: AbortSignal) {
    const { uid, resourceVersion } = (await this.readClaim(plan, signal))?.metadata ?? {};
    if (!uid || !resourceVersion) return;
    await this.read(() => this.api(signal, ({ core }, opts) => core.deleteNamespacedPersistentVolumeClaim({
      ...this.location(plan.name), body: { preconditions: { uid, resourceVersion } },
    }, opts)));
  }

  async ensurePolicies(name: string, signal: AbortSignal, client?: PolicyClient) {
    for (const body of sandboxNetworkPolicies(this.options, name, client)) {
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
}
