import type { ActionPermit } from "@ownbot/adapter-kit";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { computerOwnerKey } from "@ownbot/adapter-kit";
import { OWNER_UPLOAD_SIZE_HEADER } from "../../contracts/src/sandbox-owner.ts";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.ts";
import { readKubernetesSettings } from "./kubernetes-settings.ts";
import { USER, context, fixtureSkills, request } from "./kubernetes-sandbox.test-support.ts";

// A test may forge a permit: the provider only passes it through (see permit-boundary.test.ts).
const permit = {} as ActionPermit;

it.skipIf(process.env.VERIFY_KUBERNETES_SANDBOX !== "1")("runs a computer on the disposable k3d cluster", async () => {
  const { KubeConfig, CoreV1Api, NodeV1Api } = await import("@kubernetes/client-node");
  const config = new KubeConfig();
  config.loadFromDefault();
  if (!config.getCurrentContext().includes("ownbot-s5") && process.env.KUBERNETES_SERVICE_HOST === undefined) {
    throw new Error("The live test requires the disposable ownbot-s5 cluster");
  }
  const options = readKubernetesSettings({ ...process.env, KUBERNETES_SANDBOX_SCREEN: "true" });
  const core = config.makeApiClient(CoreV1Api);
  const runtimeApi = config.makeApiClient(NodeV1Api);
  const hasGvisor = await runtimeApi.readRuntimeClass({ name: options.runtimeClassName }).then(() => true, (error: unknown) => {
    if (typeof error === "object" && error && "code" in error && error.code === 404) return false;
    throw error;
  });
  const botId = randomUUID();
  const ownerKey = computerOwnerKey(options.deployment, USER, botId);
  const runtime = { name: `fixture-runtime-${botId}`, namespace: options.namespace };
  options.providers.codex = { claim: runtime.name, version: "fixture", entry: "bin/codex", hosts: [] };
  const provider = new KubernetesSandboxProvider(options);
  let provision = request({
    botId, ownerKey, requiredRuntime: hasGvisor ? "member" : "owner",
    agentProvider: "codex", modelGateway: true, skills: fixtureSkills(),
    egress: { revision: 1, hosts: [], mode: "open" },
  });
  const fixture = { name: `private-fixture-${botId.slice(0, 8)}`, namespace: options.controlNamespace };
  const signal = AbortSignal.timeout(300_000);
  const scoped = () => {
    const ctx = context(signal);
    return { ...ctx, botId, authority: { ...ctx.authority, botId, generation: provision.generation, fence: provision.fence } };
  };
  try {
    await core.createNamespacedPersistentVolumeClaim({ namespace: runtime.namespace, body: {
      metadata: runtime, spec: { accessModes: ["ReadWriteOnce"], storageClassName: options.storageClass, resources: { requests: { storage: "1Gi" } } },
    } });
    await core.createNamespacedPod({ namespace: fixture.namespace, body: {
      metadata: fixture, spec: { automountServiceAccountToken: false, restartPolicy: "Never", containers: [{
        name: "http", image: options.computerImage, command: ["/usr/local/bin/node", "-e",
          "require('node:http').createServer((_, res) => res.end('private fixture')).listen(8080, '0.0.0.0')"],
        readinessProbe: { tcpSocket: { port: 8080 } },
      }] },
    } });
    let privateIp: string | undefined;
    while (!privateIp) {
      signal.throwIfAborted();
      const target = await core.readNamespacedPod(fixture);
      if (target.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True")) privateIp = target.status.podIP;
      if (!privateIp) await delay(500, undefined, { signal });
    }
    expect(await fetch(`http://${privateIp}:8080`, { signal }).then((response) => response.text())).toBe("private fixture");

    let ref = await provider.provision(provision, permit, scoped());
    await provider.prepare(ref, permit, scoped());
    const run = async (command: string) => {
      const frames = [];
      for await (const frame of provider.execute(ref, { command, timeoutMs: 10_000 }, permit, scoped())) frames.push(frame);
      return frames;
    };
    const frames = await run("printf 'k3d fixture\n'; printf 'stderr fixture\n' >&2; exit 7");
    expect(frames).toEqual(expect.arrayContaining([{ type: "stdout", data: "k3d fixture\n" }, { type: "stderr", data: "stderr fixture\n" }]));
    expect(frames.at(-1)).toMatchObject({ type: "exit", code: 7 });
    await provider.writeFile(ref, { path: "fixture.txt", content: "hello from k3d", append: false }, permit, scoped());
    expect(await provider.readFile(ref, "fixture.txt", { maxBytes: 64 }, permit, scoped())).toEqual({ content: "hello from k3d", truncated: false });
    expect((await provider.listFiles(ref, ".", permit, scoped())).entries).toEqual(expect.arrayContaining([expect.objectContaining({ path: "fixture.txt" })]));
    const skill = await run("cat .agents/skills/fixture/references/example.txt; test -r .agents/skills/fixture/SKILL.md");
    expect(skill).toEqual(expect.arrayContaining([{ type: "stdout", data: "fixture reference" }]));
    expect(skill.at(-1)).toMatchObject({ type: "exit", code: 0 });
    const readOnly = await run("printf changed > .agents/skills/fixture/SKILL.md");
    expect(readOnly.at(-1)).not.toMatchObject({ code: 0 });
    const file = Buffer.from("from a run attachment");
    await provider.writeFileBytes(ref, { path: "attachment.txt", sizeBytes: file.length, bytes: (async function* () { yield file; })() }, permit, scoped());
    await expect(provider.readFile(ref, "attachment.txt", { maxBytes: 64 }, permit, scoped()))
      .resolves.toEqual({ content: file.toString(), truncated: false });
    const direct = await run(`curl --noproxy '*' --fail --max-time 2 http://${privateIp}:8080/`);
    expect(direct.at(-1)).toMatchObject({ type: "exit", code: expect.any(Number) });
    expect(direct.at(-1)).not.toMatchObject({ code: 0 });
    const blocked = await run(`curl --proxy http://egress-proxy:4750 --fail --max-time 4 http://${privateIp}/`);
    expect(blocked.at(-1)).toMatchObject({ type: "exit", code: expect.any(Number) });
    expect(blocked.at(-1)).not.toMatchObject({ code: 0 });
    const pod = await core.readNamespacedPod({ name: ref.providerRef, namespace: options.namespace });
    if (hasGvisor) expect(pod.spec?.runtimeClassName).toBe(options.runtimeClassName);
    const screen = await provider.screenTarget({ botId, ownerKey, generation: ref.generation }, signal, "start");
    expect(screen).toBeDefined();
    const screenshot = await fetch(new URL("/v1/screenshot", screen!.origin), {
      method: "POST", headers: { authorization: screen!.authorization }, signal,
    });
    expect(screenshot.status).toBe(200);
    expect(screenshot.headers.get("content-type")).toBe("image/jpeg");
    await screenshot.body?.cancel();
    const lease = { userId: USER, botId, ownerKey, generation: ref.generation, instance: screen!.instance,
      sessionId: randomUUID(), expiresAt: Date.now() + 60_000 };
    await expect(provider.screenControl(lease, "acquire", signal)).resolves.toEqual({ instance: screen!.instance });
    const upload = (sessionId: string) => fetch(new URL("/v1/owner-files/upload", screen!.origin), {
      method: "POST", signal, body: "from the owner",
      headers: {
        authorization: screen!.authorization, [OWNER_UPLOAD_SIZE_HEADER]: "14",
        "x-ownbot-path": Buffer.from("owner.txt").toString("base64url"),
        "x-ownbot-screen-session": sessionId, "x-ownbot-expires-at": String(lease.expiresAt),
      },
    });
    const refused = await upload(randomUUID());
    expect(refused.status).toBe(403);
    await refused.body?.cancel();
    const accepted = await upload(lease.sessionId);
    expect(accepted.status).toBe(200);
    await accepted.body?.cancel();
    await provider.screenControl(lease, "release", signal);

    const scope = { ownerKey, generation: ref.generation, fence: 5 };
    await provider.workspaceOperation(botId, { ...scope, operation: { action: "update" } }, signal);
    await expect(core.readNamespacedPod({ name: ref.providerRef, namespace: options.namespace })).rejects.toMatchObject({ code: 404 });
    const revisions = await provider.workspaceOperation(botId, { ...scope, operation: { action: "revisions" } }, signal);
    const [backup] = await revisions.json() as { id: string }[];
    expect(backup?.id).toBeDefined();

    provision = { ...provision, generation: 4, fence: 6 };
    ref = await provider.provision(provision, permit, scoped());
    await provider.writeFile(ref, { path: "owner.txt", content: "after checkpoint", append: false }, permit, scoped());
    await provider.workspaceOperation(botId, {
      ownerKey, generation: provision.generation, fence: 7, operation: { action: "recover", revision: backup!.id },
    }, signal);
    provision = { ...provision, generation: 5, fence: 8 };
    ref = await provider.provision(provision, permit, scoped());
    await expect(provider.readFile(ref, "owner.txt", { maxBytes: 64 }, permit, scoped()))
      .resolves.toEqual({ content: "from the owner", truncated: false });
    await expect(provider.readFile(ref, "attachment.txt", { maxBytes: 64 }, permit, scoped()))
      .resolves.toEqual({ content: file.toString(), truncated: false });
  } finally {
    const cleanup = AbortSignal.timeout(30_000);
    await Promise.allSettled([
      provider.stop({ botId, providerRef: "", generation: provision.generation }, { ownerKey, fence: provision.fence + 1 }, cleanup),
      core.deleteNamespacedPod(fixture),
    ]);
    await core.deleteNamespacedPersistentVolumeClaim(runtime).catch(() => {});
  }
}, 340_000);
