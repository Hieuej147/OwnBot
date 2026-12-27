import type { V1ConfigMap, V1NetworkPolicy, V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import { skillContentDigest, skillsDigest, type ProvisionRequest, type SandboxContext } from "@ownbot/adapter-kit";
import { vi } from "vitest";
import type { KubernetesSandboxSdk } from "./kubernetes-sandbox.ts";
import { readKubernetesSettings } from "./kubernetes-settings.ts";

export const USER = "31000000-0000-4000-8000-000000000001";
export const BOT = "31000000-0000-4000-8000-000000000002";
export const pinnedImage = "registry.example.test/ownbot/fixture@sha256:" + "d".repeat(64);

export function settings() {
  return readKubernetesSettings({
    KUBERNETES_SANDBOX_COMPUTER_IMAGE: pinnedImage, KUBERNETES_SANDBOX_PROXY_IMAGE: pinnedImage,
    KUBERNETES_SANDBOX_MASTER_KEY: "fixture-master-key-for-kubernetes-tests",
    KUBERNETES_SANDBOX_EXCLUDED_CIDRS: "10.42.0.0/16,10.43.0.0/16,192.0.2.12/32",
    KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED: "true",
    KUBERNETES_SANDBOX_PROVIDER_RUNTIMES: JSON.stringify({
      codex: { claim: "codex-runtime", version: "1.2.3", entry: "bin/codex", hosts: ["api.example.test"] },
    }),
  });
}

export const emptySkills = { digest: skillsDigest([]), skills: [] };

export function fixtureSkills() {
  const content = "---\nname: fixture\ndescription: Example skill\n---\n\nUse the fixture.\n";
  const files = { "references/example.txt": Buffer.from("fixture reference").toString("base64") };
  const skills = [{
    slug: "fixture", revisionId: "31000000-0000-4000-8000-000000000005", content, files,
    contentDigest: skillContentDigest(content, files),
  }];
  return { skills, digest: skillsDigest(skills) };
}

export function request(overrides: Partial<ProvisionRequest> = {}): ProvisionRequest {
  return { botId: BOT, ownerKey: "a".repeat(64), generation: 3, fence: 4, egress: { revision: 1, hosts: [] }, ...overrides };
}

export function context(signal = new AbortController().signal): SandboxContext {
  const issuedAt = Date.now();
  return {
    botId: BOT, userId: USER, signal,
    authority: { botId: BOT, userId: USER, runId: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 59_000, generation: 3, fence: 4, operationId: crypto.randomUUID() },
  };
}

export function fakeKubernetes() {
  const pods = new Map<string, V1Pod>();
  const claims = new Map<string, V1PersistentVolumeClaim>();
  const configMaps = new Map<string, V1ConfigMap>();
  const policies = new Map<string, V1NetworkPolicy>();
  const missing = () => Object.assign(new Error("fixture missing"), { code: 404 });
  const read = <T>(objects: Map<string, T>, name: string) => {
    const object = objects.get(name);
    if (!object) throw missing();
    return structuredClone(object);
  };
  const store = <T extends { metadata?: { name?: string } }>(objects: Map<string, T>, body: T) => {
    objects.set(body.metadata!.name!, structuredClone(body));
    return structuredClone(body);
  };
  const addPod = ({ body }: { body: V1Pod }) => {
    const name = body.metadata!.name!;
    body.metadata = { ...body.metadata, uid: crypto.randomUUID(), resourceVersion: "1" };
    body.status = { phase: "Running", podIP: name.endsWith("-proxy") ? "10.42.0.12" : "10.42.0.13", conditions: [{ type: "Ready", status: "True" }],
      containerStatuses: [{ name: "computer", image: pinnedImage, imageID: pinnedImage, ready: true,
        restartCount: 0, state: { running: {} } }] };
    return store(pods, body);
  };
  const socket = { close: vi.fn(), addEventListener: vi.fn() };
  const bootstrapKeys: string[] = [];
  const sdk = {
    core: {
      createNamespacedPod: vi.fn(async (input: { body: V1Pod }) => addPod(input)),
      readNamespacedPod: vi.fn(async ({ name }: { name: string }) => read(pods, name)),
      listNamespacedPod: vi.fn(async () => ({ items: [...pods.values()] })),
      deleteNamespacedPod: vi.fn(async ({ name }: { name: string }) => { pods.delete(name); return {}; }),
      createNamespacedPersistentVolumeClaim: vi.fn(async ({ body }: { body: V1PersistentVolumeClaim }) => {
        body.metadata = { ...body.metadata, uid: crypto.randomUUID(), resourceVersion: "1" };
        return store(claims, body);
      }),
      replaceNamespacedPersistentVolumeClaim: vi.fn(async ({ name, body }: { name: string; body: V1PersistentVolumeClaim }) => {
        if (claims.get(name)?.metadata?.resourceVersion !== body.metadata?.resourceVersion) {
          throw Object.assign(new Error("fixture conflict"), { code: 409 });
        }
        body.metadata!.resourceVersion = String(Number(body.metadata!.resourceVersion) + 1);
        return store(claims, body);
      }),
      deleteNamespacedPersistentVolumeClaim: vi.fn(async ({ name }: { name: string }) => { claims.delete(name); return {}; }),
      createNamespacedConfigMap: vi.fn(async ({ body }: { body: V1ConfigMap }) => store(configMaps, body)),
      readNamespacedPersistentVolumeClaim: vi.fn(async ({ name }: { name: string }) => read(claims, name)),
    },
    network: {
      createNamespacedNetworkPolicy: vi.fn(async ({ body }: { body: V1NetworkPolicy }) => store(policies, body)),
      readNamespacedNetworkPolicy: vi.fn(async ({ name }: { name: string }) => read(policies, name)),
    },
    attach: { attach: vi.fn(async (...args: unknown[]) => {
      for await (const key of args[5] as AsyncIterable<string>) bootstrapKeys.push(key);
      return socket;
    }) },
    exec: { exec: vi.fn(async (..._args: unknown[]) => socket) },
  };
  const fetcher = vi.fn<typeof fetch>(async (url) => Response.json(String(url).endsWith("/jobs/activity") ? { active: false }
    : { ready: true, guard: true, offline: true, proxy: true, workspace: true, shellIsolation: "namespace" }));
  return { sdk: sdk as unknown as KubernetesSandboxSdk, ...sdk, addPod, fetcher, pods, claims, policies, configMaps, bootstrapKeys };
}
