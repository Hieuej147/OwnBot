import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createKubernetesProviderSignIn } from "./kubernetes-provider-login.ts";
import { readKubernetesSettings } from "./kubernetes-settings.ts";

// The runtime claim holds a fake CLI seeded by the live run: `device` prints a device
// code and signs in after a few seconds, `paste` prints a Claude-style page and signs in with the code.
const FAKE = "/opt/ownbot/provider-runtime/bin/fake-cli";
const status = { args: ["-c", 'test -s "$1"', "ownbot", "/opt/ownbot/provider-home/auth.json"], json: false };
const fake = (mode: string, hosts: string[]) => ({
  claim: process.env.OWNBOT_SIGN_IN_RUNTIME_CLAIM!, version: "fixture", entry: "bin/fake-cli", hosts,
  signIn: { login: [FAKE, mode], home: [], loginEnv: [], status, catalog: { protocol: "codex", args: [] } },
});

it.skipIf(process.env.VERIFY_KUBERNETES_SIGN_IN !== "1")("signs in through pods on the disposable k3d cluster", async () => {
  const { KubeConfig, CoreV1Api } = await import("@kubernetes/client-node");
  const config = new KubeConfig();
  config.loadFromDefault();
  if (!config.getCurrentContext().includes("ownbot-s5")) throw new Error("The live test requires the disposable ownbot-s5 cluster");
  const options = readKubernetesSettings({
    ...process.env,
    KUBERNETES_SANDBOX_PROVIDER_RUNTIMES: JSON.stringify({ codex: fake("device", ["auth.openai.com"]), claude: fake("paste", ["claude.ai"]) }),
  });
  const core = config.makeApiClient(CoreV1Api);
  const namespace = options.namespace;
  const signIn = createKubernetesProviderSignIn(options, undefined, { sweepEveryMs: 0 });
  const call = async (handler: typeof fetch, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await handler(new URL(path, "http://kubernetes-sign-in.invalid"), {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    expect(response.status, `${method} ${path}`).toBe(200);
    return await response.json() as Record<string, unknown>;
  };
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 180) => {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(value)}`);
      await delay(1000);
    }
  };
  /** Sign-in pods not yet being deleted. */
  const podsOf = async (prefix: string) => (await core.listNamespacedPod({ namespace, labelSelector: "ownbot.io/provider-sign-in" })).items
    .filter(({ metadata }) => !metadata?.deletionTimestamp).map(({ metadata }) => metadata!.name!).filter((name) => name.startsWith(prefix));
  const claimExists = (name: string) => core.readNamespacedPersistentVolumeClaim({ name, namespace }).then(
    (claim) => !claim.metadata?.deletionTimestamp, (error: { code?: number }) => { if (error.code === 404) return false; throw error; });
  /** Whether the claim holds a non-empty auth.json; the credential itself is never read. */
  const signedInFile = async (claimName: string) => {
    const name = `signin-check-${randomUUID().slice(0, 8)}`;
    await core.createNamespacedPod({ namespace, body: {
      metadata: { name, labels: { "app.kubernetes.io/name": "ownbot-provider-helper" } },
      spec: { automountServiceAccountToken: false, restartPolicy: "Never", securityContext: { fsGroup: 1000 }, containers: [{
        name: "check", image: options.computerImage, command: ["/bin/sh", "-c", "test -s /var/lib/ownbot-check/auth.json"],
        securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
        volumeMounts: [{ name: "home", mountPath: "/var/lib/ownbot-check" }],
      }], volumes: [{ name: "home", persistentVolumeClaim: { claimName } }] },
    } });
    const phase = await until(async () => (await core.readNamespacedPod({ name, namespace })).status?.phase, (value) => value === "Succeeded" || value === "Failed");
    await core.deleteNamespacedPod({ name, namespace });
    return phase === "Succeeded";
  };
  const homeOf = async (prefix: string) => {
    const pod = await core.readNamespacedPod({ name: (await podsOf(prefix))[0]!, namespace });
    return pod.metadata!.labels!["ownbot.io/provider-home"]!;
  };

  // A member: the browser code goes in through the terminal, the credential lands in the member's home.
  const member = { userId: randomUUID(), homeRef: randomUUID(), generation: 1 };
  const flow = { home: member, flowId: randomUUID(), expiresAt: Date.now() + 9 * 60_000 };
  expect(await call(signIn.personal, "/providers/personal")).toEqual(["claude", "codex"]);
  expect(await call(signIn.personal, "/providers/personal/claude", { ...flow, action: "start" })).toEqual({ state: "connecting" });
  const shown = await until(() => call(signIn.personal, "/providers/personal/claude", { ...flow, action: "poll" }), (value) => Boolean(value.challenge));
  expect(shown).toEqual({ state: "connecting", challenge: {
    kind: "url", acceptsCode: true, url: "https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&state=fixture",
  } });
  const memberHome = await homeOf("ownbot-login-");
  expect(await call(signIn.personal, "/providers/personal/claude", { ...flow, action: "answer", code: "fixture-code" })).toEqual({ state: "connecting" });
  await until(() => call(signIn.personal, "/providers/personal/claude", { ...flow, action: "poll" }), (value) => value.state === "ready");
  expect(await call(signIn.personal, "/providers/personal/claude", { ...flow, action: "confirm" })).toEqual({ state: "ready" });
  expect(await podsOf("ownbot-login-")).toEqual([]);
  expect(await signedInFile(memberHome)).toBe(true);

  // The owner: a device code, approved by the (fake) provider, marks the owner's home as signed in.
  expect(await call(signIn.owner, "/providers/codex", { action: "connect" })).toMatchObject({ status: "connecting" });
  const device = await until(async () => ((await call(signIn.owner, "/providers")).providers as { id: string; login?: unknown }[])
    .find(({ id }) => id === "codex")!, (setting) => Boolean(setting.login), 120);
  expect(device.login).toEqual({ kind: "device", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" });
  const ownerHome = await homeOf("ownbot-login-");
  await until(async () => ((await call(signIn.owner, "/providers")).providers as { id: string; status: string }[])
    .find(({ id }) => id === "codex")!.status, (value) => value === "ready");
  expect(await podsOf("ownbot-login-")).toEqual([]);
  expect(await signedInFile(ownerHome)).toBe(true);
  expect(await call(signIn.owner, "/providers/codex", { action: "disconnect" })).toMatchObject({ status: "signed_out" });
  expect(await signedInFile(ownerHome)).toBe(false);

  // Cancel: the pods and the member's unfinished home are removed.
  const cancelled = { home: { ...member, homeRef: randomUUID() }, flowId: randomUUID(), expiresAt: Date.now() + 9 * 60_000 };
  await call(signIn.personal, "/providers/personal/claude", { ...cancelled, action: "start" });
  const cancelledHome = await homeOf("ownbot-login-");
  expect(await call(signIn.personal, "/providers/personal/claude", { action: "remove", home: cancelled.home, flowId: cancelled.flowId })).toEqual({ state: "failed" });
  expect(await podsOf("ownbot-login-")).toEqual([]);
  await until(() => claimExists(cancelledHome), (exists) => !exists, 60);

  // Timeout: the CLI is stopped at the deadline and the sweep removes the pods and the home.
  const expiring = { home: { ...member, homeRef: randomUUID() }, flowId: randomUUID(), expiresAt: Date.now() + 20_000 };
  await call(signIn.personal, "/providers/personal/claude", { ...expiring, action: "start" });
  const expiringHome = await homeOf("ownbot-login-");
  const login = (await podsOf("ownbot-login-")).find((name) => !name.endsWith("-proxy"))!;
  await until(async () => (await core.readNamespacedPod({ name: login, namespace })).status?.phase, (phase) => phase === "Failed", 90);
  await signIn.sweep();
  expect(await podsOf("ownbot-login-")).toEqual([]);
  await until(() => claimExists(expiringHome), (exists) => !exists, 60);

  expect(await call(signIn.personal, "/providers/personal/claude", { action: "remove", home: member })).toEqual({ state: "failed" });
  await until(() => claimExists(memberHome), (exists) => !exists, 60);
}, 900_000);
