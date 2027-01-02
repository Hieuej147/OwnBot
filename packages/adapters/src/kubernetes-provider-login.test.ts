import type { V1Pod, V1Status } from "@kubernetes/client-node";
import type { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createKubernetesProviderSignIn } from "./kubernetes-provider-login.ts";
import { readKubernetesSettings } from "./kubernetes-settings.ts";
import { USER, fakeKubernetes, pinnedImage } from "./kubernetes-sandbox.test-support.ts";

const HOME = { userId: USER, homeRef: "31000000-0000-4000-8000-000000000009", generation: 2 };
const FLOW = "31000000-0000-4000-8000-00000000000f";
const status = { args: ["-c", 'test -s "$1"', "ownbot", "/opt/ownbot/provider-home/auth.json"], json: false };
const catalog = { protocol: "codex", args: ["app-server"] };
const runtimes = {
  codex: { claim: "codex-runtime", version: "1.2.3", entry: "bin/codex", hosts: ["auth.openai.com", "chatgpt.com"],
    signIn: { login: ["/opt/ownbot/provider-runtime/bin/codex", "login", "--device-auth"], home: ["CODEX_HOME=/opt/ownbot/provider-home"], loginEnv: [], status, catalog } },
  claude: { claim: "claude-runtime", version: "2.0.0", entry: "claude", hosts: ["claude.ai", "claude.com", "platform.claude.com"],
    signIn: { login: ["/opt/ownbot/provider-runtime/claude", "auth", "login"], home: ["CLAUDE_CONFIG_DIR=/opt/ownbot/provider-home"], loginEnv: [], status, catalog: { protocol: "claude", args: [] } } },
  pi: { claim: "pi-runtime", version: "0.9.0", entry: "pi", hosts: ["api.example.test"],
    signIn: { home: ["PI_OFFLINE=1"], loginEnv: [], status, key: "*", signedInFile: "/opt/ownbot/provider-home/.ownbot-api-key", catalog: { protocol: "pi", args: [] } } },
  grok: { claim: "grok-runtime", version: "1.0.0", entry: "grok", hosts: ["x.ai"] },
};

function options() {
  return readKubernetesSettings({
    KUBERNETES_SANDBOX_COMPUTER_IMAGE: pinnedImage, KUBERNETES_SANDBOX_PROXY_IMAGE: pinnedImage,
    KUBERNETES_SANDBOX_MASTER_KEY: "fixture-master-key-for-kubernetes-tests",
    KUBERNETES_SANDBOX_EXCLUDED_CIDRS: "10.42.0.0/16,10.43.0.0/16", KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED: "true",
    KUBERNETES_SANDBOX_PROVIDER_RUNTIMES: JSON.stringify(runtimes),
  });
}

/** A cluster whose sign-in pods print `output` and whose homes hold what the helpers wrote. */
function cluster(start = 1_000_000) {
  const kube = fakeKubernetes();
  const clock = { now: start };
  const terminals = new Map<string, { output: string; answered: boolean; answers: string[] }>();
  const homes = new Map<string, { key?: string; wiped: number }>();
  const commands: string[][] = [];
  kube.exec.exec.mockImplementation(async (...args: unknown[]) => {
    const [, name, , command, stdout, , stdin, , finish] = args as [string, string, string, string[], Writable, null, Readable | null, boolean, (status: V1Status) => void];
    commands.push(command);
    const input = stdin ? Buffer.concat(await stdin.toArray()).toString("utf8") : "";
    const pod = kube.pods.get(name)!;
    const claim = pod.spec!.volumes!.find(({ name: volume }) => volume === "provider-home")!.persistentVolumeClaim!.claimName;
    const home = homes.get(claim) ?? { wiped: 0 };
    homes.set(claim, home);
    const terminal = terminals.get(name) ?? { output: "", answered: false, answers: [] };
    terminals.set(name, terminal);
    let ok = true;
    if (command[2]?.startsWith("if test -e /login/answered")) stdout.write((terminal.answered ? "1" : "0") + terminal.output);
    else if (command[2]?.startsWith("set -C")) {
      ok = !terminal.answered;
      if (ok) Object.assign(terminal, { answered: true, answers: [...terminal.answers, input] });
    } else if (command[2]?.startsWith("umask 077")) home.key = input;
    else if (command[2]?.startsWith("find")) Object.assign(home, { key: undefined, wiped: home.wiped + 1 });
    else if (command.some((part) => part.endsWith("list-models.ts"))) stdout.write(JSON.stringify({ models: [{ id: "fixture-model", name: "Fixture", efforts: [] }] }));
    finish({ status: ok ? "Success" : "Failure" });
    return { close: vi.fn(), addEventListener: vi.fn() };
  });
  const signIn = createKubernetesProviderSignIn(options(), kube.sdk, { now: () => clock.now, sweepEveryMs: 0 });
  const call = async (handler: typeof fetch, method: string, path: string, body?: unknown) => {
    const response = await handler(new URL(path, "http://kubernetes-sign-in.invalid"), {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return {
    kube, clock, terminals, homes, commands, signIn,
    personal: (path: string, body?: unknown, method = "POST") => call(signIn.personal, method, path, body),
    owner: (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => call(signIn.owner, method, path, body),
    pod: (component: string) => [...kube.pods.values()].find((pod) => pod.metadata?.labels?.["app.kubernetes.io/name"] === component),
    finish: (pod: V1Pod, phase: "Succeeded" | "Failed") => { kube.pods.get(pod.metadata!.name!)!.status = { phase }; },
  };
}

const envelope = (expiresAt: number) => ({ home: HOME, flowId: FLOW, expiresAt });

describe("Kubernetes provider sign-in", () => {
  it("runs a member's device sign-in in an isolated pod on the member's own home", async () => {
    const test = cluster();
    const flow = envelope(test.clock.now + 9 * 60_000);
    expect((await test.personal("/providers/personal", undefined, "GET")).body).toEqual(["claude", "codex", "pi"]);
    expect((await test.personal("/providers/personal/codex", { ...flow, action: "start" })).body).toEqual({ state: "connecting" });

    const login = test.pod("ownbot-provider-login")!;
    const proxy = test.pod("ownbot-egress-proxy")!;
    const claim = [...test.kube.claims.values()][0]!;
    expect(claim.metadata?.name).toMatch(/^ownbot-ph-/);
    expect(login.spec).toMatchObject({
      automountServiceAccountToken: false, restartPolicy: "Never", runtimeClassName: "gvisor", dnsPolicy: "None",
      hostAliases: [{ ip: proxy.status!.podIP, hostnames: ["egress-proxy"] }],
      volumes: [
        { name: "provider-runtime", persistentVolumeClaim: { claimName: "codex-runtime", readOnly: true } },
        { name: "provider-home", persistentVolumeClaim: { claimName: claim.metadata?.name } },
        { name: "tmp", emptyDir: { medium: "Memory" } }, { name: "login", emptyDir: { medium: "Memory" } },
      ],
    });
    const container = login.spec!.containers[0]!;
    expect(container.command!.slice(0, 5)).toEqual(["/usr/bin/timeout", "--kill-after=2s", "540s", "/usr/bin/python3", "-I"]);
    expect(JSON.parse(container.command!.at(-1)!)).toEqual({ login: runtimes.codex.signIn.login, status });
    expect(container.securityContext).toMatchObject({ runAsNonRoot: true, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    expect(container.env).toEqual(expect.arrayContaining([
      { name: "CODEX_HOME", value: "/opt/ownbot/provider-home" }, { name: "DISABLE_AUTOUPDATER", value: "1" },
      { name: "HTTPS_PROXY", value: "http://egress-proxy:4750" }, { name: "BROWSER", value: "true" },
    ]));
    expect(JSON.parse(proxy.spec!.containers[0]!.env![0]!.value!)).toEqual({ revision: 1, hosts: ["auth.openai.com", "chatgpt.com"] });
    // The sign-in pod accepts no connections and reaches only its proxy.
    const [client, egress] = [...test.kube.policies.values()];
    expect(client?.spec).toMatchObject({ podSelector: { matchLabels: { "app.kubernetes.io/name": "ownbot-provider-login" } }, ingress: [] });
    expect(egress?.spec?.ingress?.[0]?._from).toEqual([{ podSelector: { matchLabels: client!.spec!.podSelector!.matchLabels } }]);

    expect((await test.personal("/providers/personal/codex", { ...flow, action: "poll" })).body).toEqual({ state: "connecting" });
    test.terminals.set(login.metadata!.name!, { output: "\x1b[1mOpen https://auth.openai.com/codex/device\r\nEnter code ABCD-EFGHI\r\n", answered: false, answers: [] });
    expect((await test.personal("/providers/personal/codex", { ...flow, action: "poll" })).body).toEqual({
      state: "connecting", challenge: { kind: "device", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" },
    });
    expect((await test.personal("/providers/personal/codex", { ...flow, action: "answer", code: "nope" })).status).toBe(409);

    test.finish(login, "Succeeded");
    expect((await test.personal("/providers/personal/codex", { ...flow, action: "poll" })).body).toEqual({ state: "ready" });
    expect((await test.personal("/providers/personal/codex", { ...flow, action: "confirm" })).body).toEqual({ state: "ready" });
    expect(test.kube.pods.size).toBe(0);
    expect(test.kube.claims.has(claim.metadata!.name!)).toBe(true);
    // No sign-in output is read from the container log or an attached stream.
    expect(test.kube.attach.attach).not.toHaveBeenCalled();
  });

  it("writes a browser code once, on stdin, and hides the challenge afterwards", async () => {
    const test = cluster();
    const flow = envelope(test.clock.now + 60_000);
    await test.personal("/providers/personal/claude", { ...flow, action: "start" });
    const login = test.pod("ownbot-provider-login")!;
    const url = "https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&state=fixture-state";
    test.terminals.set(login.metadata!.name!, { output: `Visit ${url}\nPaste code here if prompted > `, answered: false, answers: [] });
    expect((await test.personal("/providers/personal/claude", { ...flow, action: "poll" })).body).toEqual({
      state: "connecting", challenge: { kind: "url", url, acceptsCode: true },
    });
    expect((await test.personal("/providers/personal/claude", { ...flow, action: "answer", code: "fixture-code#state" })).body).toEqual({ state: "connecting" });
    const write = test.commands.find((command) => command[2]?.startsWith("set -C"))!;
    expect(write.join(" ")).not.toContain("fixture-code");
    expect(test.terminals.get(login.metadata!.name!)!.answers).toEqual(["fixture-code#state\r"]);
    expect((await test.personal("/providers/personal/claude", { ...flow, action: "poll" })).body).toEqual({ state: "connecting" });
    expect((await test.personal("/providers/personal/claude", { ...flow, action: "answer", code: "again" })).status).toBe(409);
    expect((await test.personal("/providers/personal/claude", { ...flow, flowId: crypto.randomUUID(), action: "poll" })).status).toBe(404);
    test.finish(login, "Failed");
    expect((await test.personal("/providers/personal/claude", { ...flow, action: "poll" })).body).toEqual({ state: "failed" });
    expect(test.kube.pods.size).toBe(0);
  });

  it("removes a cancelled sign-in with its home, and an expired one after a restart", async () => {
    const test = cluster();
    const flow = envelope(test.clock.now + 60_000);
    await test.personal("/providers/personal/codex", { ...flow, action: "start" });
    expect((await test.personal("/providers/personal/codex", { action: "remove", home: HOME, flowId: FLOW })).body).toEqual({ state: "failed" });
    expect([test.kube.pods.size, test.kube.claims.size]).toEqual([0, 0]);

    await test.personal("/providers/personal/codex", { ...flow, action: "start" });
    await test.owner("/providers/codex", { action: "connect" });
    expect([test.kube.pods.size, test.kube.claims.size]).toEqual([4, 2]);
    // Another replica, or this one after a restart, finds the expired pods by their labels.
    const restarted = createKubernetesProviderSignIn(options(), test.kube.sdk, { now: () => test.clock.now + 60_000, sweepEveryMs: 0 });
    await restarted.sweep();
    expect(test.kube.pods.size).toBe(2);
    await createKubernetesProviderSignIn(options(), test.kube.sdk, { now: () => test.clock.now + 11 * 60_000, sweepEveryMs: 0 }).sweep();
    // The member's unconfirmed home goes with its flow; the owner's home stays.
    expect(test.kube.pods.size).toBe(0);
    expect([...test.kube.claims.keys()]).toEqual([expect.stringMatching(/^ownbot-owner-/)]);
  });

  it("saves a member's named API key through a helper pod without network", async () => {
    const test = cluster();
    const flow = envelope(test.clock.now + 60_000);
    const challenge = { state: "connecting", challenge: { kind: "key", named: true } };
    expect((await test.personal("/providers/personal/pi", { ...flow, action: "start" })).body).toEqual(challenge);
    expect([test.kube.pods.size, test.kube.claims.size]).toEqual([0, 0]);
    expect((await test.personal("/providers/personal/pi", { ...flow, action: "save_key", key: "sk-unnamed" })).body).toEqual({ state: "failed" });
    expect((await test.personal("/providers/personal/pi", { ...flow, action: "save_key", key: "OPENAI_API_KEY=sk-fixture" })).body).toEqual({ state: "ready" });
    const helper = test.kube.core.createNamespacedPod.mock.calls.map(([{ body }]) => body).at(-1)!;
    expect(helper.metadata?.labels?.["app.kubernetes.io/name"]).toBe("ownbot-provider-helper");
    expect(helper.spec?.hostAliases).toBeUndefined();
    expect(JSON.stringify(helper)).not.toContain("sk-fixture");
    expect([...test.homes.values()][0]?.key).toBe("OPENAI_API_KEY=sk-fixture");
    expect(test.kube.pods.size).toBe(0);
    expect((await test.personal("/providers/personal/pi", { ...flow, action: "confirm" })).body).toEqual({ state: "ready" });
    expect((await test.personal("/providers/personal/pi", { ...flow, action: "save_key", key: "OPENAI_API_KEY=sk-other" })).status).toBe(409);
  });

  it("lists a member's models in a pod limited to the provider's hosts", async () => {
    const test = cluster();
    expect((await test.personal("/providers/personal/codex/models", HOME)).status).toBe(404);
    await test.personal("/providers/personal/pi", { ...envelope(test.clock.now + 60_000), action: "save_key", key: "OPENAI_API_KEY=sk-fixture" });
    const models = await test.personal("/providers/personal/pi/models", HOME);
    expect(models.body).toEqual({ models: [{ id: "fixture-model", name: "Fixture", efforts: [] }] });
    const pod = test.kube.core.createNamespacedPod.mock.calls.map(([{ body }]) => body).find(({ metadata }) => metadata?.name?.endsWith("-models"))!;
    expect(pod.spec?.containers[0]?.env).toEqual(expect.arrayContaining([{ name: "OWNBOT_AGENT_KEY_ENV", value: "*" }]));
    expect(test.commands.at(-1)).toEqual(["/usr/bin/timeout", "--kill-after=2s", "60s", "/usr/local/bin/node", "--disable-warning=ExperimentalWarning",
      "/opt/ownbot/apps/agent-computer/src/list-models.ts", "pi", "/opt/ownbot/provider-runtime/pi"]);
    expect(test.kube.pods.size).toBe(0);
    expect((await test.personal("/providers/personal/pi/usage/read", HOME)).body).toEqual({ windows: [] });
  });

  it("signs the owner in, keeps readiness on the owner home and disconnects by wiping it", async () => {
    const test = cluster();
    const list = async () => Object.fromEntries(((await test.owner("/providers")).body.providers as { id: string }[]).map((setting) => [setting.id, setting]));
    const before = await list();
    expect(before.codex).toEqual({ id: "codex", version: "1.2.3", versions: ["1.2.3"], status: "signed_out", acceptsKey: false });
    expect(before.grok).toMatchObject({ status: "unavailable", signInUnavailableReason: "kubernetes_cli_signin_unavailable" });
    expect(before.opencode).toMatchObject({ version: null, status: "unavailable" });

    expect((await test.owner("/providers/codex", { action: "connect" })).body).toMatchObject({ status: "connecting" });
    const login = test.pod("ownbot-provider-login")!;
    expect(login.spec?.runtimeClassName).toBeUndefined();
    expect(login.spec?.containers[0]?.command?.[2]).toBe("600s");
    expect((await test.owner("/providers/codex", { action: "connect" })).status).toBe(409);
    test.terminals.set(login.metadata!.name!, { output: "https://auth.openai.com/codex/device\nABCD-EFGH\n", answered: false, answers: [] });
    expect((await list()).codex).toMatchObject({ status: "connecting", login: { kind: "device", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGH" } });

    test.finish(login, "Succeeded");
    expect((await list()).codex).toMatchObject({ status: "ready" });
    expect(test.kube.pods.size).toBe(0);
    const home = [...test.kube.claims.values()][0]!;
    expect(home.metadata?.annotations?.["ownbot.io/signed-in"]).toBe("1.2.3");
    expect((await test.owner("/providers/codex/models")).body).toEqual({ models: [{ id: "fixture-model", name: "Fixture", efforts: [] }] });

    expect((await test.owner("/providers/codex", { action: "disconnect" })).body).toMatchObject({ status: "signed_out" });
    expect(test.homes.get(home.metadata!.name!)?.wiped).toBe(1);
    expect(test.kube.claims.get(home.metadata!.name!)?.metadata?.annotations?.["ownbot.io/signed-in"]).toBeUndefined();
    expect((await test.owner("/providers/codex", { action: "install", version: "1.2.4" })).status).toBe(409);
    expect((await test.owner("/providers/codex", { action: "key", key: "sk-fixture" })).status).toBe(409);
  });

  it("refuses runtimes with an invalid sign-in", () => {
    const invalid = (signIn: unknown) => () => readKubernetesSettings({
      KUBERNETES_SANDBOX_COMPUTER_IMAGE: pinnedImage, KUBERNETES_SANDBOX_PROXY_IMAGE: pinnedImage,
      KUBERNETES_SANDBOX_MASTER_KEY: "fixture-master-key-for-kubernetes-tests", KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED: "true",
      KUBERNETES_SANDBOX_EXCLUDED_CIDRS: "10.42.0.0/16,10.43.0.0/16",
      KUBERNETES_SANDBOX_PROVIDER_RUNTIMES: JSON.stringify({ codex: { ...runtimes.codex, signIn } }),
    });
    const valid = runtimes.codex.signIn;
    expect(invalid(valid)).not.toThrow();
    for (const signIn of [{ ...valid, login: ["codex", "login"] }, { ...valid, home: ["lower=case"] }, { ...valid, login: undefined },
      { ...valid, status: { args: [] } }, { ...valid, signedInFile: "/etc/passwd" }, { ...valid, catalog: { protocol: "Codex!", args: [] } }]) {
      expect(invalid(signIn)).toThrow("Invalid KUBERNETES_SANDBOX_PROVIDER_RUNTIMES sign-in");
    }
  });
});
