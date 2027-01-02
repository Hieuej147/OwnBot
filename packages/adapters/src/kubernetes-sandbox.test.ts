import type { ActionPermit } from "@ownbot/adapter-kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { loadAllYaml, loadYaml } from "@kubernetes/client-node";
// The package has no exports map; this is the generated serializer the typed API calls use.
import { ObjectSerializer } from "@kubernetes/client-node/dist/gen/models/ObjectSerializer.js";
import { SandboxUnavailableError, computerOwnerKey, teamComputerKey } from "@ownbot/adapter-kit";
import { computerName, computerPod, homeClaim, runtimeClass, sandboxNetworkPolicies } from "./kubernetes-resources.ts";
import { NON_PUBLIC_IPV4 } from "./kubernetes-settings.ts";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.ts";
import { USER, context, emptySkills, fakeKubernetes, fixtureSkills, request, settings } from "./kubernetes-sandbox.test-support.ts";

// A test may forge a permit: the provider only passes it through (see permit-boundary.test.ts).
const permit = {} as ActionPermit;

describe("Kubernetes sandbox", () => {
  it("finds the workspace claim precreated by the Compose migration", async () => {
    const kube = fakeKubernetes();
    const options = { ...settings(), deployment: "production" };
    const userId = "10000000-0000-4000-8000-000000000001";
    const botId = "20000000-0000-4000-8000-000000000002";
    const ownerKey = computerOwnerKey(options.deployment, userId, botId);
    const name = "ownbot-53c88530d278b146929c42efca21788fc80e87";
    kube.claims.set(name, {
      metadata: {
        name, namespace: options.namespace,
        labels: { "ownbot.io/deployment": "production", "ownbot.io/claim-kind": "workspace",
          "ownbot.io/bot": botId, "ownbot.io/generation": "5" },
        annotations: { "ownbot.io/home": "2f937eea2410dcaf485f886da9908bcaff1409cdbc930a04e1eba6359e7ee223" },
      },
    });
    kube.core.createNamespacedPersistentVolumeClaim.mockRejectedValueOnce(Object.assign(new Error("Already exists"), { code: 409 }));
    const caller = context();
    const provider = new KubernetesSandboxProvider(options, kube.sdk, kube.fetcher);
    const ref = await provider.provision(request({ botId, ownerKey, generation: 5, requiredRuntime: "member" }), permit, {
      ...caller, botId, userId, authority: { ...caller.authority, botId, userId, generation: 5 },
    });
    expect(ref.providerRef).toBe(name);
    expect(kube.core.readNamespacedPersistentVolumeClaim).toHaveBeenCalledWith(expect.objectContaining({ name }), expect.anything());
    expect(kube.pods.get(name)?.spec?.volumes).toContainEqual({
      name: "workspace", persistentVolumeClaim: { claimName: name },
    });
  });

  it("creates the proxy and isolated member pod and passes bootstrap only on stdin", async () => {
    const kube = fakeKubernetes();
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    const provision = request();
    const ref = await provider.provision(provision, permit, context());
    expect(ref).toMatchObject({ kind: "kubernetes", generation: provision.generation, fresh: true });
    const pod = kube.pods.get(ref.providerRef)!;
    expect(pod.spec).toMatchObject({
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", runtimeClassName: "gvisor",
      hostAliases: [{ ip: "10.42.0.12", hostnames: ["egress-proxy"] }],
      containers: [{ securityContext: { privileged: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true,
        allowPrivilegeEscalation: false, runAsUser: 1000 }, stdin: true, stdinOnce: true }],
    });
    expect(kube.attach.attach).toHaveBeenCalledOnce();
    expect(kube.bootstrapKeys).toEqual([expect.stringMatching(/^[0-9a-f]{64}\n$/)]);
    expect(JSON.stringify(pod)).not.toContain(kube.bootstrapKeys[0]!.trim());
    expect(kube.network.createNamespacedNetworkPolicy.mock.invocationCallOrder[1]).toBeLessThan(kube.core.createNamespacedPod.mock.invocationCallOrder[0]!);

    const peer = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    expect(await peer.provision(provision, permit, context())).toMatchObject({ providerRef: ref.providerRef, fresh: false });
    await peer.prepare(ref, permit, context());
    expect(kube.attach.attach).toHaveBeenCalledOnce();
    await peer.stop(ref, { ownerKey: request().ownerKey, fence: 5 }, context().signal);
    expect(kube.pods.size).toBe(0);
    expect(kube.claims.has(ref.providerRef)).toBe(true);
  });

  it("uses owner settings and never falls back after a RuntimeClass refusal", async () => {
    expect(runtimeClass(settings(), "owner")).toBeUndefined();
    expect(runtimeClass({ ...settings(), ownerRuntime: "runsc", runtimeClassName: "isolated" }, "owner")).toBe("isolated");
    expect(runtimeClass(settings(), "member")).toBe("gvisor");
    const kube = fakeKubernetes();
    kube.core.createNamespacedPod.mockImplementation(async (input) => {
      if (input.body.spec?.runtimeClassName) throw Object.assign(new Error("RuntimeClass does not exist"), { code: 403 });
      return kube.addPod(input);
    });
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    await expect(provider.provision(request(), permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(kube.core.createNamespacedPod).toHaveBeenCalledTimes(2);
    expect(kube.pods.size).toBe(0);
    expect(kube.attach.attach).not.toHaveBeenCalled();
  });

  it("cleans up an ambiguously accepted create with its UID and preserves a foreign pod", async () => {
    const kube = fakeKubernetes();
    kube.core.createNamespacedPod.mockImplementation(async (input) => {
      const created = kube.addPod(input);
      if (input.body.spec?.runtimeClassName) throw new Error("fixture lost its response");
      return created;
    });
    const opts = settings();
    const provider = new KubernetesSandboxProvider(opts, kube.sdk, kube.fetcher);
    await expect(provider.provision(request(), permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(kube.core.deleteNamespacedPod).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ preconditions: { uid: expect.any(String), resourceVersion: "1" } }),
    }), expect.anything());
    const input = request();
    const name = computerName(opts.deployment, input.ownerKey, input.botId);
    kube.addPod({ body: { metadata: { name } } });
    const deletes = kube.core.deleteNamespacedPod.mock.calls.length;
    await expect(provider.provision(input, permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(kube.core.deleteNamespacedPod.mock.calls).toHaveLength(deletes);
  });

  it("removes its pod and proxy when cancellation arrives during an accepted create", async () => {
    const kube = fakeKubernetes();
    const controller = new AbortController();
    let accepted!: () => void;
    const submitted = new Promise<void>((resolve) => { accepted = resolve; });
    kube.core.createNamespacedPod.mockImplementation(async (input) => {
      const resource = kube.addPod(input);
      if (!input.body.spec?.runtimeClassName) return resource;
      accepted();
      return new Promise<typeof resource>(() => {});
    });
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    const result = provider.provision(request(), permit, context(controller.signal));
    // Attach a rejection handler before releasing the accepted-create barrier.
    const cancelled = result.catch((error: unknown) => error);
    await submitted;
    const reason = new Error("fixture cancellation");
    controller.abort(reason);
    await expect(cancelled).resolves.toBe(reason);
    expect(kube.pods.size).toBe(0);
  });

  it("keeps signed streaming exec and files on the normal computer API", async () => {
    const kube = fakeKubernetes();
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/exec" || path === "/files/read") {
        const body = JSON.parse(String(init?.body)) as { authority: unknown; signature: string };
        expect(body.authority).toMatchObject({ botId: request().botId, generation: request().generation });
        expect(body.signature).toMatch(/^[0-9a-f]{64}$/);
        if (path === "/files/read") return Response.json({ content: "file fixture", truncated: false });
        return new Response([
          JSON.stringify({ type: "stdout", data: "fixture" }),
          JSON.stringify({ type: "exit", code: 7, timedOut: false, truncated: false, clean: true }),
        ].join("\n") + "\n");
      }
      return kube.fetcher(url, init);
    });
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, fetcher);
    const ref = await provider.provision(request(), permit, context());
    const frames = [];
    for await (const frame of provider.execute(ref, { command: "fixture", timeoutMs: 1000 }, permit, context())) frames.push(frame);
    expect(frames).toEqual([
      { type: "stdout", data: "fixture" },
      { type: "exit", code: 7, timedOut: false, truncated: false, clean: true },
    ]);
    await expect(provider.readFile(ref, "fixture.txt", { maxBytes: 100 }, permit, context()))
      .resolves.toEqual({ content: "file fixture", truncated: false });
  });

  it("rejects a stale stop and reports terminal pods for idle cleanup", async () => {
    const kube = fakeKubernetes();
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    const ref = await provider.provision(request(), permit, context());
    await provider.stop(ref, { ownerKey: request().ownerKey, fence: 3 }, context().signal);
    expect(kube.core.deleteNamespacedPod).not.toHaveBeenCalled();
    kube.pods.get(ref.providerRef)!.status!.phase = "Failed";
    expect(await provider.exitedComputers(context().signal)).toEqual([{ providerRef: ref.providerRef, botId: ref.botId, generation: 3 }]);
  });

  it("denies raw egress in both modes and allows only the matching proxy and host controller", () => {
    const [computer, proxy] = sandboxNetworkPolicies(settings(), "fixture");
    expect(computer.spec?.egress).toEqual([{
      to: [{ podSelector: { matchLabels: { "ownbot.io/computer": "fixture", "app.kubernetes.io/name": "ownbot-egress-proxy" } } }],
      ports: [{ port: 4750, protocol: "TCP" }],
    }]);
    // Check the JSON the typed client sends: a field it does not know is dropped, and an ingress rule
    // without `from` admits every pod.
    const wire = (policy: typeof computer) => ObjectSerializer.serialize(policy, "V1NetworkPolicy", "") as {
      spec: { ingress: Array<{ from?: unknown }> };
    };
    expect(wire(computer).spec.ingress[0]?.from).toEqual([{
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ownbot" } },
      podSelector: { matchLabels: { "ownbot.io/computer-client": "true" } },
    }]);
    expect(wire(proxy).spec.ingress[0]?.from).toEqual([{
      podSelector: { matchLabels: { "ownbot.io/computer": "fixture", "app.kubernetes.io/name": "ownbot-computer" } },
    }]);
    expect(proxy.spec?.egress?.[0]?.to).toEqual([{ ipBlock: { cidr: "0.0.0.0/0", except: expect.arrayContaining([
      "10.42.0.0/16", "10.43.0.0/16", "192.0.2.12/32", "169.254.0.0/16", "192.168.0.0/16",
    ]) } }]);
    expect(proxy.spec?.egress?.[1]?.ports).toEqual([{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }]);
  });

  it("mounts a scoped personal claim into the computer only", async () => {
    const kube = fakeKubernetes();
    const options = { ...settings(), screen: true };
    const provider = new KubernetesSandboxProvider(options, kube.sdk, kube.fetcher);
    const provision = request({ agentProvider: "codex", profile: "agent", skills: emptySkills, personalProviderHome: {
      userId: USER, generation: 1, homeRef: "31000000-0000-4000-8000-000000000003",
    } });
    const plan = homeClaim(options, "fixture", provision, USER)!;
    const ref = await provider.provision(provision, permit, context());
    const pod = kube.pods.get(ref.providerRef)!;
    expect(plan.kind).toBe("personal-home");
    expect(pod.spec?.volumes).toContainEqual({ name: "provider-home", persistentVolumeClaim: { claimName: plan.name } });
    expect(pod.spec?.containers[0]?.volumeMounts).toContainEqual({ name: "provider-home", mountPath: "/opt/ownbot/provider-home" });
    expect(pod.spec?.containers[1]?.volumeMounts?.some(({ name }) => name === "provider-home")).toBe(false);
    const otherUser = "31000000-0000-4000-8000-000000000004";
    expect(() => homeClaim(options, "fixture", provision, otherUser)).toThrow("scope mismatch");
    expect(homeClaim(options, "fixture", { ...provision, personalProviderHome: { ...provision.personalProviderHome!, userId: otherUser } }, otherUser)?.name).not.toBe(plan.name);
  });

  it("shares the desktop socket directory between containers under gVisor", () => {
    const options = { ...settings(), screen: true };
    const mounts = (pod: ReturnType<typeof computerPod>) => pod.spec!.containers.map((container) =>
      container.volumeMounts!.find(({ name }) => name === "desktop-run"));
    // runc: the init container prepares a private subdirectory of the emptyDir for both containers.
    const runc = computerPod(options, "ownbot-fixture", {}, {}, request({ requiredRuntime: "owner" }), "10.42.0.12");
    expect(runc.spec?.runtimeClassName).toBeUndefined();
    expect(mounts(runc)).toEqual(Array(2).fill({ name: "desktop-run", mountPath: "/opt/ownbot/desktop-run", subPath: "run" }));
    expect(Object.keys(runc.metadata!.annotations!).some((key) => key.startsWith("dev.gvisor."))).toBe(false);
    // gVisor gives each container its own view of a volume, so a Unix socket one creates is missing in
    // the other. A pod-shared gVisor tmpfs has no subPath; its root takes the run directory's owner and mode.
    const runsc = computerPod(options, "ownbot-fixture", {}, {}, request(), "10.42.0.12");
    expect(runsc.spec?.runtimeClassName).toBe("gvisor");
    expect(mounts(runsc)).toEqual(Array(2).fill({ name: "desktop-run", mountPath: "/opt/ownbot/desktop-run" }));
    expect(runsc.metadata?.annotations).toMatchObject({
      "dev.gvisor.spec.mount.desktop-run.share": "pod",
      "dev.gvisor.spec.mount.desktop-run.type": "tmpfs",
      "dev.gvisor.spec.mount.desktop-run.options": "rw,rprivate,mode=0711,uid=1001,gid=1001,size=256m",
    });
    const init = runsc.spec!.initContainers![0]!;
    expect(init.volumeMounts!.some(({ name }) => name === "desktop-run")).toBe(false);
    expect(init.command!.join(" ")).not.toContain("/scratch");
  });

  it("gives gateway runs a relay-only home and permits ingress from host services only", () => {
    expect(homeClaim(settings(), "fixture", request({ agentProvider: "codex", modelGateway: true }), USER)?.kind).toBe("relay-home");
    const yaml = readFileSync(new URL("../../../infra/kubernetes/network-policies.yaml", import.meta.url), "utf8");
    expect(yaml.split("\n---\n")[1]).toMatch(/name: model-gateway-ingress[\s\S]+ownbot\.io\/computer-client: "true"[\s\S]+port: 4443/);
    expect(yaml.split("\n---\n")[1]).not.toMatch(/namespaceSelector|ipBlock/);
  });

  it("uses a Kustomize image pin and keeps Caddy state on a ReadWriteOnce claim", () => {
    const base = new URL("../../../infra/kubernetes/", import.meta.url);
    const kustomization = loadYaml<{ resources: string[]; images: { name: string; newTag: string }[] }>(
      readFileSync(new URL("kustomization.yaml", base), "utf8"),
    );
    const resources = loadAllYaml(readFileSync(new URL("edge.yaml", base), "utf8"));
    expect(kustomization.resources).toContain("edge.yaml");
    expect(kustomization.images).toContainEqual({ name: "ownbot-edge", newTag: "configure" });
    expect(resources).toContainEqual(expect.objectContaining({
      kind: "Deployment",
      spec: expect.objectContaining({
        replicas: 1,
        strategy: { type: "Recreate" },
        template: expect.objectContaining({
          spec: expect.objectContaining({
            containers: [expect.objectContaining({
              image: "ownbot-edge",
              volumeMounts: expect.arrayContaining([{ name: "caddy-data", mountPath: "/data" }]),
            })],
            volumes: expect.arrayContaining([{ name: "caddy-data", persistentVolumeClaim: { claimName: "ownbot-edge-data" } }]),
          }),
        }),
      }),
    }));
    expect(resources).toContainEqual(expect.objectContaining({
      kind: "PersistentVolumeClaim",
      metadata: { name: "ownbot-edge-data", namespace: "ownbot" },
      spec: expect.objectContaining({ accessModes: ["ReadWriteOnce"] }),
    }));
    expect(resources).toContainEqual(expect.objectContaining({
      kind: "Service",
      spec: expect.objectContaining({
        type: "LoadBalancer",
        externalTrafficPolicy: "Local",
        ports: [
          { name: "http", port: 80, targetPort: "http", protocol: "TCP" },
          { name: "https", port: 443, targetPort: "https", protocol: "TCP" },
          { name: "http3", port: 443, targetPort: "http3", protocol: "UDP" },
        ],
      }),
    }));
  });

  it("starts Caddy without privilege escalation by removing its file capability from the edge image", () => {
    const edge = loadAllYaml(readFileSync(new URL("../../../infra/kubernetes/edge.yaml", import.meta.url), "utf8"))
      .find((resource) => resource.kind === "Deployment");
    expect(edge.spec.template.spec.securityContext.sysctls)
      .toContainEqual({ name: "net.ipv4.ip_unprivileged_port_start", value: "80" });
    expect(edge.spec.template.spec.containers[0].securityContext)
      .toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    // With no_new_privs, exec of a binary that carries file capabilities fails with EPERM.
    const dockerfile = readFileSync(new URL("../../../infra/compose/Dockerfile", import.meta.url), "utf8");
    const stage = dockerfile.slice(dockerfile.indexOf(" AS edge\n"));
    expect(stage).toMatch(/^RUN setcap -r \/usr\/bin\/caddy$/m);
  });

  it("limits edge egress to the API, cluster DNS, and public HTTPS", () => {
    const policies = loadAllYaml(readFileSync(new URL("../../../infra/kubernetes/network-policies.yaml", import.meta.url), "utf8"));
    const edge = policies.find((policy) => policy.metadata.name === "edge");
    const api = policies.find((policy) => policy.metadata.name === "api-ingress");
    const edgeSelector = { matchLabels: { "app.kubernetes.io/name": "ownbot-edge" } };
    const apiSelector = { matchLabels: { "app.kubernetes.io/name": "ownbot-api" } };
    const apiPorts = [{ port: 3000, protocol: "TCP" }, { port: 4301, protocol: "TCP" }];

    expect(edge.spec).toEqual({
      podSelector: edgeSelector,
      policyTypes: ["Ingress", "Egress"],
      ingress: [{ ports: [{ port: 80, protocol: "TCP" }, { port: 443, protocol: "TCP" }, { port: 443, protocol: "UDP" }] }],
      egress: [
        { to: [{ podSelector: apiSelector }], ports: apiPorts },
        {
          to: [{
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
            podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
          }],
          ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
        },
        {
          to: [{ ipBlock: { cidr: "0.0.0.0/0", except: expect.arrayContaining(NON_PUBLIC_IPV4) } }],
          ports: [{ port: 443, protocol: "TCP" }],
        },
      ],
    });
    expect(ObjectSerializer.serialize(api, "V1NetworkPolicy", "").spec).toEqual({
      podSelector: apiSelector,
      policyTypes: ["Ingress"],
      ingress: [
        { from: [{ podSelector: edgeSelector }], ports: apiPorts },
        {
          from: [{ podSelector: {
            matchExpressions: [{ key: "app.kubernetes.io/name", operator: "In", values: ["ownbot-api", "ownbot-worker"] }],
          } }],
          ports: [{ port: 3000, protocol: "TCP" }],
        },
      ],
    });
  });
});

describe("Kubernetes computer operations", () => {
  it("starts jailed jobs and controls them from another replica using the current owner and generation", async () => {
    const kube = fakeKubernetes();
    const options = settings();
    const ownerKey = computerOwnerKey(options.deployment, USER, request().botId);
    const jobId = "3." + crypto.randomUUID();
    const job = { jobId, status: "running", exitCode: null, stdout: "", stderr: "", truncated: false };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.startsWith("/jobs/")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          authority: { generation: 3, userId: USER }, signature: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        return Response.json({ ...job, ...(path === "/jobs/cancel" ? { status: "cancelled" } : {}) });
      }
      return kube.fetcher(url, init);
    });
    const provider = new KubernetesSandboxProvider(options, kube.sdk, fetcher);
    const ref = await provider.provision(request({ ownerKey }), permit, context());
    await expect(provider.startCommandJob(ref, { command: "sleep 60", timeoutMs: 90_000 }, permit, context())).resolves.toEqual(job);
    const peer = new KubernetesSandboxProvider(options, kube.sdk, fetcher);
    const ctx = context();
    const control = { ownerKey, jobId, action: "status" as const, generation: 3, fence: 4, authority: ctx.authority };
    await expect(peer.commandJob(ref.botId, control, permit, ctx.signal)).resolves.toEqual(job);
    await expect(peer.commandJob(ref.botId, { ...control, action: "cancel" }, permit, ctx.signal)).resolves.toMatchObject({ status: "cancelled" });
    const calls = fetcher.mock.calls.length;
    await expect(peer.commandJob(ref.botId, { ...control, ownerKey: "b".repeat(64) }, permit, ctx.signal)).rejects.toMatchObject({ code: "not_found" });
    await expect(peer.commandJob(ref.botId, { ...control, fence: 3, authority: { ...ctx.authority, fence: 3 } }, permit, ctx.signal)).rejects.toMatchObject({ code: "not_found" });
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it("binds screen control to the live instance and refuses an agent takeover before dispatch", async () => {
    const kube = fakeKubernetes();
    const options = { ...settings(), screen: true };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return Response.json({ ready: true, guard: true, offline: true, proxy: true, workspace: true, desktop: true });
      if (path === "/v1/screen/control-lease") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ id: expect.any(String), action: "acquire" });
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    });
    const provider = new KubernetesSandboxProvider(options, kube.sdk, fetcher);
    const ownerKey = computerOwnerKey(options.deployment, USER, request().botId);
    const ref = await provider.provision(request({ ownerKey }), permit, context());
    const scope = { botId: ref.botId, userId: USER, ownerKey, generation: ref.generation };
    const target = await provider.screenTarget(scope, context().signal);
    const lease = { ...scope, instance: target!.instance, sessionId: crypto.randomUUID(), expiresAt: Date.now() + 90_000 };
    await expect(provider.screenControl(lease, "acquire", context().signal)).resolves.toEqual({ instance: target!.instance });
    const calls = fetcher.mock.calls.length;
    await expect(provider.screenControl({ ...lease, instance: "a".repeat(64) }, "acquire", context().signal)).resolves.toBeUndefined();
    expect(() => provider.desktop(ref, { command: "takeover" }, permit, context())).toThrow("Agent-requested desktop takeover");
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it("delivers run uploads through the signed generation-bound file writer", async () => {
    const kube = fakeKubernetes();
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/files/write-raw")) {
        const headers = new Headers(init?.headers);
        expect(headers.get("x-ownbot-path")).toBe("fixture.txt");
        expect(headers.get("x-ownbot-signature")).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.parse(Buffer.from(headers.get("x-ownbot-authority")!, "base64url").toString())).toMatchObject({ generation: 3, userId: USER });
        expect(await new Response(init?.body).text()).toBe("fixture");
        return Response.json({ bytes: 7 });
      }
      return kube.fetcher(url, init);
    });
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, fetcher);
    const ref = await provider.provision(request(), permit, context());
    const bytes = (async function* () { yield Buffer.from("fixture"); })();
    await expect(provider.writeFileBytes(ref, { path: "fixture.txt", bytes, sizeBytes: 7 }, permit, context())).resolves.toEqual({ bytes: 7 });
    await expect(provider.writeFileBytes({ ...ref, generation: 4 }, { path: "fixture.txt", bytes, sizeBytes: 7 }, permit, context()))
      .rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("provisions a Pi gateway computer with a relay home and a read-only runtime", async () => {
    const kube = fakeKubernetes();
    const options = settings();
    options.providers.pi = { claim: "fixture-pi-runtime", entry: "pi", version: "fixture", hosts: ["api.openai.com"] };
    const provider = new KubernetesSandboxProvider(options, kube.sdk, kube.fetcher);
    const ref = await provider.provision(request({ profile: "agent", agentProvider: "pi", modelGateway: true, requiredRuntime: "member" }),
      permit, context());
    const pod = kube.pods.get(ref.providerRef)!;
    expect(pod.spec?.containers[0]?.env).toContainEqual({ name: "OWNBOT_AGENT_MODEL_GATEWAY", value: "1" });
    expect(pod.spec?.volumes).toContainEqual({
      name: "provider-runtime", persistentVolumeClaim: { claimName: "fixture-pi-runtime", readOnly: true },
    });
    const home = pod.spec?.volumes?.find(({ name }) => name === "provider-home");
    expect(home?.persistentVolumeClaim?.claimName).toMatch(/^ownbot-relay-/);
  });

  it("serializes immutable skill sources and mounts Team files and skills read-only", async () => {
    const kube = fakeKubernetes();
    const options = settings();
    const ownerKey = computerOwnerKey(options.deployment, USER, request().botId);
    const teamKey = teamComputerKey(options.deployment, USER);
    const skills = fixtureSkills();
    const provider = new KubernetesSandboxProvider(options, kube.sdk, kube.fetcher);
    const input = request({ ownerKey, teamKey, teamShared: true, requiredRuntime: "owner", agentProvider: "codex", modelGateway: true, skills });
    const ref = await provider.provision(input, permit, context());
    const pod = ObjectSerializer.serialize(kube.pods.get(ref.providerRef), "V1Pod", "");
    const [source] = [...kube.configMaps.values()];
    const map = ObjectSerializer.serialize(source, "V1ConfigMap", "");
    expect(map).toMatchObject({
      immutable: true,
      metadata: { ownerReferences: [{ kind: "Pod", uid: pod.metadata.uid }] },
      data: { "part-00000": expect.stringContaining("skills/fixture/references/example.txt") },
    });
    expect(pod.spec.initContainers[0].volumeMounts).toContainEqual({ name: "skill-source", mountPath: "/snapshot", readOnly: true });
    expect(pod.spec.volumes).toEqual(expect.arrayContaining([
      { name: "team", persistentVolumeClaim: { claimName: "ownbot-team-" + teamKey.slice(0, 44), readOnly: true } },
      { name: "skill-source", projected: { sources: [{ configMap: { name: map.metadata.name } }] } },
    ]));
    expect(pod.spec.containers[0].volumeMounts).toEqual(expect.arrayContaining([
      { name: "skills", mountPath: "/workspace/.agents", readOnly: true },
      { name: "skill-mask", mountPath: "/opt/ownbot/provider-home/skills", readOnly: true },
      { name: "team", mountPath: "/team/shared", readOnly: true },
    ]));
    await expect(provider.provision({ ...input, teamKey: "b".repeat(64) }, permit, context()))
      .rejects.toMatchObject({ reason: "provider_private_only" });
    await expect(provider.provision({ ...input, skills: { ...skills, skills: [{ ...skills.skills[0]!, content: "tampered" }] } }, permit, context()))
      .rejects.toMatchObject({ reason: "skills_snapshot_invalid" });
    await expect(provider.provision({ ...input, modelGateway: undefined }, permit, context()))
      .rejects.toMatchObject({ reason: "provider_private_only" });
  });

  it("copies backups and staged restores with read-only sources and publishes only complete copies", async () => {
    const kube = fakeKubernetes();
    const provider = new KubernetesSandboxProvider(settings(), kube.sdk, kube.fetcher);
    const input = request();
    const ref = await provider.provision(input, permit, context());
    const signal = context().signal;
    kube.exec.exec.mockImplementation(async (...args) => {
      (args[8] as (status: { status: string }) => void)({ status: "Success" });
      return { close: vi.fn(), addEventListener: vi.fn() };
    });
    await provider.workspaceOperation(ref.botId, { ...inputScope(input), fence: 5, operation: { action: "update" } }, signal);
    const read = { ...inputScope(input), fence: 6, operation: { action: "revisions" as const } };
    const [backup] = await (await provider.workspaceOperation(ref.botId, read, signal)).json() as { id: string }[];
    expect(backup?.id).toBeDefined();
    const helper = kube.core.createNamespacedPod.mock.calls.map(([{ body }]) => body)
      .find(({ metadata }) => metadata?.labels?.["app.kubernetes.io/name"] === "ownbot-workspace-helper")!;
    const wire = ObjectSerializer.serialize(helper, "V1Pod", "");
    expect(wire.spec).toMatchObject({
      automountServiceAccountToken: false, activeDeadlineSeconds: 180, restartPolicy: "Never",
      volumes: [{ name: "workspace", persistentVolumeClaim: { readOnly: false } },
        { name: "source", persistentVolumeClaim: { claimName: ref.providerRef, readOnly: true } }],
    });
    await expect(provider.workspaceOperation(ref.botId, { ...read, fence: 4 }, signal)).rejects.toMatchObject({ name: "SandboxInUseError" });

    kube.exec.exec.mockImplementationOnce(async (...args) => {
      (args[8] as (status: { status: string }) => void)({ status: "Failure" });
      return { close: vi.fn(), addEventListener: vi.fn() };
    });
    const recover = { ...read, operation: { action: "recover" as const, revision: backup!.id } };
    await expect(provider.workspaceOperation(ref.botId, recover, signal)).rejects.toMatchObject({ reason: "backup_failed" });
    expect(await (await provider.workspaceOperation(ref.botId, read, signal)).json()).toEqual([backup]);
    await expect(provider.workspaceOperation(ref.botId, recover, signal)).resolves.toHaveProperty("ok", true);
    const restored = await provider.provision({ ...input, generation: 4, fence: 7 }, permit, context());
    expect(kube.pods.get(restored.providerRef)?.spec?.volumes?.[0]?.persistentVolumeClaim?.claimName)
      .toMatch(new RegExp(`^${ref.providerRef}-[a-f0-9-]{36}$`));
  });

  it("refuses in-app login before contacting the cluster or allocating a home", () => {
    const kube = fakeKubernetes();
    expect(() => KubernetesSandboxProvider.requireInAppCliSignIn()).toThrow(expect.objectContaining({
      name: "SandboxUnavailableError", reason: "kubernetes_cli_signin_unavailable",
    }));
    expect(kube.claims.size).toBe(0);
    expect(kube.core.createNamespacedPod).not.toHaveBeenCalled();
    expect(kube.exec.exec).not.toHaveBeenCalled();
  });
});

function inputScope({ ownerKey, generation, fence }: ReturnType<typeof request>) {
  return { ownerKey, generation, fence };
}
