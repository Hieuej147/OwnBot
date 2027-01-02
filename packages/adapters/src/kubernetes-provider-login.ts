// In-app provider CLI sign-in on Kubernetes. It runs the commands, prompts and timeouts of the Docker
// supervisor (apps/supervisor/src/personal-provider-login.ts and providers.ts) in short-lived pods on
// the provider home claim, and answers the supervisor's HTTP routes so the API services stay unchanged.
// All state lives in the cluster (pods, claim annotations), so any API replica can continue a flow.
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type * as Kubernetes from "@kubernetes/client-node";
import {
  AGENT_NAMED_KEY, PERSONAL_PROVIDER_LOGIN_TTL_MS, PERSONAL_SIGN_IN_PROVIDERS, PersonalProviderExecutorCommandSchema, PersonalProviderHomeSchema,
  ProviderCommandSchema, ProviderIdSchema, ProviderModelsSchema, SandboxInUseError, loginPrompt, parseNamedAgentKey, personalLoginPrompt, terminalText,
  type LoginPromptRelease, type PersonalProviderExecutorCommand, type PersonalProviderExecutorResult, type PersonalProviderHome,
  type ProviderCommand, type ProviderId, type ProviderLoginChallenge, type ProviderModels, type ProviderSetting,
} from "@ownbot/adapter-kit";
import { KubernetesObjects, bounded, ready, type KubernetesSandboxSdk } from "./kubernetes-objects.ts";
import {
  CLAIM_KIND, COMPONENT, DEPLOYMENT, PROXY_PORT, SCOPE, digest, ownerHomeClaim, personalHomeClaim, providerHomeEnv, proxyPod, runtimeClass, security,
  type ClaimPlan,
} from "./kubernetes-resources.ts";
import type { KubernetesProviderRelease, KubernetesProviderSignIn, KubernetesSandboxOptions } from "./kubernetes-settings.ts";

/** The sign-in pod and the model-listing pod: the only pods of a sign-in scope that reach the proxy. */
const LOGIN = "ownbot-provider-login";
/** Key writer and home wipe: no network at all. */
const HELPER = "ownbot-provider-helper";
/** Every pod of a sign-in scope: "owner" or "personal". */
const SIGN_IN = "ownbot.io/provider-sign-in";
/** The home claim a sign-in scope writes. */
const HOME_CLAIM = "ownbot.io/provider-home";
const FLOW = "ownbot.io/login-flow";
const EXPIRES = "ownbot.io/login-expires";
/** Owner home claim: signed in by in-app sign-in (the release version that checked it). */
const SIGNED_IN = "ownbot.io/signed-in";
/** Personal home claim: the flow that saved its API key. */
const KEY_FLOW = "ownbot.io/key-flow";

const PROVIDER_HOME = "/opt/ownbot/provider-home";
const PROVIDER_RUNTIME = "/opt/ownbot/provider-runtime";
const KEY_FILE = `${PROVIDER_HOME}/.ownbot-api-key`;
const LIST_MODELS = "/opt/ownbot/apps/agent-computer/src/list-models.ts";
const PROXY_URL = `http://egress-proxy:${PROXY_PORT}`;
/** The owner's sign-in may wait ten minutes for the user, within the device code's lifetime (Docker LOGIN_TIMEOUT_MS). */
const OWNER_LOGIN_MS = 10 * 60_000;
const OUTPUT_MAX = 128 * 1024;
const MODELS_MAX = 2 * 1024 * 1024;
const HELPER_MS = 180_000;
const START_MS = 25_000;
const MODELS_MS = 120_000;
const MODEL_CACHE_MS = 60_000;

/**
 * Runs the sign-in command in a terminal. Output goes to a memory volume, never to the container
 * log; answers arrive through a pipe written by exec. Exits 0 only when the CLI succeeded and the
 * provider's own home check passes.
 */
const LOGIN_WRAPPER = String.raw`
import json, os, pty, select, signal, subprocess, sys
spec = json.loads(sys.argv[1])
limit = 131072
os.mkfifo("/login/input", 0o600)
output = os.open("/login/output", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
pid, terminal = pty.fork()
if pid == 0:
    os.execv(spec["login"][0], spec["login"])
answers = os.open("/login/input", os.O_RDWR | os.O_NONBLOCK)
size = 0
while True:
    readable = select.select([terminal, answers], [], [])[0]
    if answers in readable:
        os.write(terminal, os.read(answers, 4096))
    if terminal in readable:
        try:
            chunk = os.read(terminal, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            break
        size += len(chunk)
        if size > limit:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            sys.exit(3)
        os.write(output, chunk)
if os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) != 0:
    sys.exit(1)
check = subprocess.run(["/bin/sh", *spec["status"]["args"]], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    stdout=subprocess.PIPE if spec["status"]["json"] else subprocess.DEVNULL, timeout=60)
if check.returncode != 0:
    sys.exit(2)
if spec["status"]["json"]:
    try:
        accounts = json.loads(check.stdout) if len(check.stdout) <= limit else None
    except ValueError:
        accounts = None
    if not isinstance(accounts, list) or not accounts:
        sys.exit(2)
`;
const READ_OUTPUT = `if test -e /login/answered; then printf 1; else printf 0; fi; exec head -c ${OUTPUT_MAX} /login/output`;
/** One answer per sign-in: the marker is created exclusively before the code reaches the terminal. */
const WRITE_ANSWER = 'set -C; : > /login/answered || exit 9; head -c "$1" > /login/input';
const SAVE_KEY = 'umask 077; file=$(mktemp "$1/.key.XXXXXX"); head -c "$3" > "$file"; mv -T "$file" "$2"';
const WIPE_HOME = 'find "$1" -mindepth 1 -delete';

type Pod = Kubernetes.V1Pod;
type Refusal = "not_found" | "conflict" | "unavailable" | "failed";
type SignedIn = KubernetesProviderRelease & { signIn: KubernetesProviderSignIn };

class SignInRefusal extends Error {
  constructor(readonly code: Refusal) {
    super(code);
  }
}

interface Scope {
  provider: ProviderId;
  release: SignedIn;
  kind: "owner" | "personal";
  claim: ClaimPlan;
  /** The sign-in pod; its proxy, policies and other pods share the prefix. */
  name: string;
}

interface Inspection {
  pod?: Pod;
  state: "none" | "starting" | "running" | "succeeded" | "failed";
  flowId?: string;
  expiresAt?: number;
}

export interface KubernetesProviderSignInOptions {
  now?: () => number;
  /** How often expired sign-ins are removed; 0 only runs the first sweep. */
  sweepEveryMs?: number;
}

/**
 * In-app sign-in for every provider whose runtime names a sign-in (KUBERNETES_SANDBOX_PROVIDER_RUNTIMES
 * `signIn`). `owner` and `personal` answer the supervisor's owner and member provider routes.
 */
export function createKubernetesProviderSignIn(options: KubernetesSandboxOptions, sdk?: KubernetesSandboxSdk, settings: KubernetesProviderSignInOptions = {}) {
  const kube = new KubernetesObjects(options, sdk);
  const now = settings.now ?? Date.now;
  const ownerModels = new Map<string, { version: string; expiresAt: number; value: ProviderModels }>();
  const personalModels = new Map<string, { version: string; expiresAt: number; value: ProviderModels }>();

  const signedIn = (provider: ProviderId): SignedIn | undefined => {
    const release = options.providers[provider];
    return release?.signIn ? release as SignedIn : undefined;
  };
  const prompt = (provider: ProviderId, release: SignedIn): LoginPromptRelease => ({
    id: provider, hosts: release.hosts, ...(release.signIn.loginFlow ? { loginFlow: release.signIn.loginFlow } : {}),
    ...(release.signIn.acpSignIn ? { acpSignIn: true } : {}), ...(release.signIn.mspSignIn ? { mspSignIn: true as const } : {}),
  });
  // Kimi ACP still requires a sign-in file outside the gateway profile (Docker acceptsHostKey).
  const acceptsHostKey = (provider: ProviderId, release: SignedIn) =>
    Boolean(release.signIn.key) || (provider === "kimi" && process.env.MODEL_GATEWAY_ENABLED === "true");

  function scope(provider: ProviderId, home?: PersonalProviderHome): Scope {
    const release = signedIn(provider);
    if (!release) throw new SignInRefusal("unavailable");
    const claim = home ? personalHomeClaim(options, provider, home) : ownerHomeClaim(options, provider);
    return { provider, release, kind: home ? "personal" : "owner", claim, name: "ownbot-login-" + digest(options.deployment, claim.name).slice(0, 36) };
  }

  function labels(target: Scope) {
    return { [DEPLOYMENT]: options.deployment, [SCOPE]: target.name, [SIGN_IN]: target.kind, [HOME_CLAIM]: target.claim.name };
  }

  function environment(target: Scope, extra: readonly string[]) {
    const pairs = new Map<string, string>();
    for (const pair of [...providerHomeEnv(target.release), ...extra]) {
      const split = pair.indexOf("=");
      pairs.set(pair.slice(0, split), pair.slice(split + 1));
    }
    return [...pairs].map(([name, value]) => ({ name, value }));
  }

  const proxyEnv = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((key) => `${key}=${PROXY_URL}`).concat("NO_PROXY=", "no_proxy=");

  /** A pod on the provider runtime and home claim. With a proxy it may reach only the provider's hosts. */
  function providerPod(target: Scope, spec: {
    name: string; component: typeof LOGIN | typeof HELPER; command: string[]; env: string[]; expiresAt: number; flowId?: string; proxyIp?: string; scratch?: boolean;
  }): Pod {
    const runtimeClassName = runtimeClass(options, target.kind === "owner" ? "owner" : "member");
    return {
      apiVersion: "v1", kind: "Pod",
      metadata: {
        name: spec.name, namespace: options.namespace, labels: { ...options.podLabels, ...labels(target), [COMPONENT]: spec.component },
        annotations: { ...options.podAnnotations, [EXPIRES]: String(spec.expiresAt), ...(spec.flowId ? { [FLOW]: spec.flowId } : {}) },
      },
      spec: {
        automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", terminationGracePeriodSeconds: 5,
        activeDeadlineSeconds: Math.max(1, Math.ceil((spec.expiresAt - now()) / 1000) + 30),
        runtimeClassName, dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] },
        ...(spec.proxyIp ? { hostAliases: [{ ip: spec.proxyIp, hostnames: ["egress-proxy"] }] } : {}),
        securityContext: { fsGroup: 1000, fsGroupChangePolicy: "OnRootMismatch" },
        volumes: [
          { name: "provider-runtime", persistentVolumeClaim: { claimName: target.release.claim, readOnly: true } },
          { name: "provider-home", persistentVolumeClaim: { claimName: target.claim.name } },
          { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "128Mi" } },
          ...(spec.scratch ? [{ name: "login", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }] : []),
        ],
        containers: [{
          name: "login", image: options.computerImage, securityContext: security(1000, Boolean(runtimeClassName)), workingDir: "/opt/ownbot",
          command: spec.command, env: environment(target, spec.proxyIp ? [...spec.env, ...proxyEnv] : spec.env),
          volumeMounts: [
            { name: "provider-runtime", mountPath: PROVIDER_RUNTIME, readOnly: true }, { name: "provider-home", mountPath: PROVIDER_HOME },
            { name: "tmp", mountPath: "/tmp" }, ...(spec.scratch ? [{ name: "login", mountPath: "/login" }] : []),
          ],
          resources: { limits: { cpu: options.cpuLimit ?? "2", memory: options.memoryLimit ?? "2Gi" } },
        }],
      },
    };
  }

  async function create(body: Pod, signal: AbortSignal): Promise<Pod | undefined> {
    try {
      return await kube.api(signal, ({ core }, opts) => core.createNamespacedPod({ namespace: options.namespace, body }, opts));
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === 409) return undefined;
      throw error;
    }
  }

  /** Reads a pod of this scope; a pod of another scope, deployment or kind is not this scope's. */
  async function scoped(target: Scope, name: string, signal: AbortSignal) {
    const pod = await kube.pod(name, signal);
    const found = pod?.metadata?.labels;
    if (!pod || found?.[DEPLOYMENT] !== options.deployment || found[SCOPE] !== target.name || found[SIGN_IN] !== target.kind ||
        found[HOME_CLAIM] !== target.claim.name) return undefined;
    return pod;
  }

  /** Deletes this pod instance; with `wait`, until it is gone, so its name can be used again. */
  async function discard(pod: Pod | undefined, signal: AbortSignal, wait = false) {
    const { name, uid } = pod?.metadata ?? {};
    if (!name || !uid) return;
    await kube.read(() => kube.api(signal, ({ core }, opts) => core.deleteNamespacedPod({
      ...kube.location(name), body: { propagationPolicy: "Background", preconditions: { uid } },
    }, opts)));
    while (wait && (await kube.pod(name, signal))?.metadata?.uid === uid) await delay(500, undefined, { signal });
  }

  async function exec(name: string, command: string[], input: Buffer | undefined, maxBytes: number, signal: AbortSignal) {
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
    const stdin = input ? Readable.from([input]) : null;
    const connecting = kube.clients().then(({ exec: api }) => {
      signal.throwIfAborted();
      return api.exec(options.namespace, name, "login", command, stdout, null, stdin, false, finish);
    });
    try {
      const socket = await bounded(connecting, signal);
      const closed = () => finish({ status: "Failure" });
      socket.addEventListener("close", closed, { once: true });
      socket.addEventListener("error", closed, { once: true });
      const result = await bounded(complete, signal);
      return { ok: result.status === "Success" && size <= maxBytes, output: Buffer.concat(output) };
    } finally {
      stdout.destroy();
      stdin?.destroy();
      void connecting.then((socket) => socket.close(), () => {});
    }
  }

  async function inspect(target: Scope, signal: AbortSignal): Promise<Inspection> {
    const pod = await scoped(target, target.name, signal);
    if (!pod) return { state: "none" };
    const flowId = pod.metadata?.annotations?.[FLOW];
    const expiresAt = Number(pod.metadata?.annotations?.[EXPIRES]);
    const phase = pod.status?.phase;
    const state = pod.metadata?.deletionTimestamp || phase === "Failed" || !(expiresAt > now()) && phase !== "Succeeded" ? "failed"
      : phase === "Succeeded" ? "succeeded" : ready(pod) || phase === "Running" ? "running" : "starting";
    return { pod, state, ...(flowId ? { flowId } : {}), ...(Number.isSafeInteger(expiresAt) ? { expiresAt } : {}) };
  }

  /** The sign-in challenge printed so far, unless it was answered (only allowlisted fields leave the pod). */
  async function challenge(target: Scope, personal: boolean, signal: AbortSignal): Promise<{ answered: boolean; challenge?: ProviderLoginChallenge }> {
    const read = await exec(target.name, ["/bin/sh", "-c", READ_OUTPUT], undefined, OUTPUT_MAX + 1, signal).catch(() => undefined);
    if (!read?.output.length) return { answered: false };
    const answered = read.output[0] === 0x31;
    if (answered) return { answered };
    const text = terminalText(new TextDecoder().decode(read.output.subarray(1)));
    const complete = text.slice(0, text.lastIndexOf("\n") + 1);
    const found = complete ? (personal ? personalLoginPrompt : loginPrompt)(prompt(target.provider, target.release), complete) : undefined;
    return { answered, ...(found ? { challenge: found } : {}) };
  }

  async function stopScope(target: Scope, signal: AbortSignal) {
    for (const suffix of ["", "-models", "-proxy"]) await discard(await scoped(target, target.name + suffix, signal), signal, true);
  }

  async function proxyAddress(target: Scope, expiresAt: number, signal: AbortSignal) {
    await kube.ensurePolicies(target.name, signal, LOGIN);
    const body = proxyPod(options, target.name, labels(target), { [EXPIRES]: String(expiresAt) }, { revision: 1, hosts: [...target.release.hosts] });
    const created = await create(body, signal);
    const proxy = created ?? await scoped(target, target.name + "-proxy", signal);
    const uid = proxy?.metadata?.uid;
    if (!uid || proxy.metadata?.labels?.[COMPONENT] !== "ownbot-egress-proxy") throw new SignInRefusal("unavailable");
    const running = await kube.waitForPod(target.name + "-proxy", signal, (pod) => pod.metadata?.uid === uid && Boolean(ready(pod)))
      .catch(() => { throw new SignInRefusal("unavailable"); });
    return running.status!.podIP!;
  }

  async function launch(target: Scope, flowId: string, expiresAt: number, caller: AbortSignal) {
    const login = target.release.signIn.login;
    if (!login) throw new SignInRefusal("failed");
    const signal = AbortSignal.any([caller, AbortSignal.timeout(START_MS)]);
    await kube.ensureClaim(target.claim, signal);
    const proxyIp = await proxyAddress(target, expiresAt, signal);
    if (now() >= expiresAt) throw new SignInRefusal("unavailable");
    const seconds = Math.ceil((expiresAt - now()) / 1000);
    const spec = JSON.stringify({ login, status: target.release.signIn.status });
    const created = await create(providerPod(target, {
      name: target.name, component: LOGIN, flowId, expiresAt, proxyIp, scratch: true,
      command: ["/usr/bin/timeout", "--kill-after=2s", `${seconds}s`, "/usr/bin/python3", "-I", "-c", LOGIN_WRAPPER, spec],
      env: ["TERM=xterm", "BROWSER=true", ...target.release.signIn.loginEnv],
    }), signal);
    if (!created) {
      const current = await inspect(target, signal);
      if (current.flowId !== flowId) throw new SignInRefusal("conflict");
    }
  }

  /** Runs one command in a pod on the home (optionally with the provider's egress), then removes the pod. */
  async function helper(target: Scope, command: string[], input: Buffer | undefined, maxBytes: number, caller: AbortSignal, network = false) {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(network ? MODELS_MS : HELPER_MS)]);
    const expiresAt = now() + (network ? MODELS_MS : HELPER_MS);
    const name = network ? target.name + "-models" : `${target.name}-h${randomUUID().slice(0, 8)}`;
    let pod: Pod | undefined;
    try {
      const proxyIp = network ? await proxyAddress(target, expiresAt, signal) : undefined;
      const { catalog, key } = target.release.signIn;
      pod = await create(providerPod(target, {
        name, component: network ? LOGIN : HELPER, expiresAt, command: ["/usr/bin/sleep", String(Math.ceil((network ? MODELS_MS : HELPER_MS) / 1000))],
        ...(proxyIp ? { proxyIp } : {}),
        env: network ? [
          // A saved key is read by list-models as in the Docker account computer.
          ...(key ? [`OWNBOT_AGENT_KEY_ENV=${key}`] : []),
          ...(catalog.settleMs === undefined ? [] : [`OWNBOT_MODEL_CATALOG_SETTLE_MS=${catalog.settleMs}`]),
        ] : [],
      }), signal);
      if (!pod) throw new SignInRefusal("conflict");
      const uid = pod.metadata?.uid;
      await kube.waitForPod(name, signal, (found) => found.metadata?.uid === uid && found.status?.phase === "Running");
      return await exec(name, command, input, maxBytes, signal);
    } finally {
      const cleanup = AbortSignal.timeout(5_000);
      await discard(pod ?? await scoped(target, name, cleanup).catch(() => undefined), cleanup).catch(() => {});
      if (network && !(await inspect(target, cleanup).catch(() => undefined))?.pod) {
        await discard(await scoped(target, target.name + "-proxy", cleanup).catch(() => undefined), cleanup).catch(() => {});
      }
    }
  }

  async function saveKey(target: Scope, key: string, signal: AbortSignal) {
    const bytes = Buffer.from(key, "utf8");
    const saved = await helper(target, ["/bin/sh", "-ec", SAVE_KEY, "ownbot", PROVIDER_HOME, KEY_FILE, String(bytes.length)], bytes, 0, signal);
    if (!saved.ok) throw new SignInRefusal("failed");
  }

  async function wipe(target: Scope, signal: AbortSignal) {
    if (!await kube.readClaim(target.claim, signal)) return;
    const wiped = await helper(target, ["/bin/sh", "-ec", WIPE_HOME, "ownbot", PROVIDER_HOME], undefined, 0, signal);
    if (!wiped.ok) throw new SignInRefusal("failed");
  }

  async function listModels(target: Scope, signal: AbortSignal): Promise<ProviderModels> {
    const login = await inspect(target, signal);
    if (login.state === "starting" || login.state === "running") throw new SignInRefusal("conflict");
    const { protocol, args } = target.release.signIn.catalog;
    const listed = await helper(target, ["/usr/bin/timeout", "--kill-after=2s", "60s", "/usr/local/bin/node", "--disable-warning=ExperimentalWarning",
      LIST_MODELS, protocol, `${PROVIDER_RUNTIME}/${target.release.entry}`, ...args], undefined, MODELS_MAX, signal, true);
    if (!listed.ok) throw new SignInRefusal("failed");
    try {
      return ProviderModelsSchema.parse(JSON.parse(listed.output.toString("utf8")));
    } catch {
      throw new SignInRefusal("failed");
    }
  }

  async function setOwnerSignedIn(target: Scope, value: string | undefined, signal: AbortSignal) {
    const claim = value === undefined ? await kube.readClaim(target.claim, signal) : await kube.ensureClaim(target.claim, signal);
    if (!claim || claim.metadata?.annotations?.[SIGNED_IN] === value) return;
    await kube.annotateClaim(claim, SIGNED_IN, value, signal);
  }

  // Owner: the supervisor's /providers routes (apps/supervisor/src/providers.ts).

  async function ownerStatus(provider: ProviderId, signal: AbortSignal): Promise<ProviderSetting> {
    const release = signedIn(provider);
    if (!release) {
      return { id: provider, version: options.providers[provider]?.version ?? null, status: "unavailable", versions: [], acceptsKey: false,
        signInUnavailableReason: "kubernetes_cli_signin_unavailable" };
    }
    const target = scope(provider);
    let login = await inspect(target, signal);
    if (login.state === "succeeded") await setOwnerSignedIn(target, release.version, signal);
    if (login.state === "succeeded" || login.state === "failed") {
      await stopScope(target, signal);
      ownerModels.delete(provider);
      login = { state: "none" };
    }
    const attempt = login.state !== "none";
    const shown = login.state === "running" ? await challenge(target, false, signal) : undefined;
    const claim = attempt ? undefined : await kube.readClaim(target.claim, signal);
    const connected = Boolean(claim?.metadata?.annotations?.[SIGNED_IN]);
    const optional = release.signIn.signInOptional;
    return {
      id: provider, version: release.version, versions: [release.version],
      status: attempt ? "connecting" : optional || connected ? "ready" : "signed_out",
      acceptsKey: acceptsHostKey(provider, release), ...(optional ? { signInOptional: true as const, signedIn: connected } : {}),
      ...(shown?.challenge ? { login: shown.challenge } : {}),
    };
  }

  async function ownerCommand(provider: ProviderId, command: ProviderCommand, signal: AbortSignal): Promise<ProviderSetting> {
    const release = signedIn(provider);
    if (command.action === "check" || command.action === "refresh_models") {
      ownerModels.delete(provider);
      return ownerStatus(provider, signal);
    }
    // Operators pin and provision Kubernetes runtimes; the supervisor's installer does not run here.
    if (!release || command.action === "install" || command.action === "update" || command.action === "rollback" || command.action === "skip") {
      throw new SignInRefusal("conflict");
    }
    const target = scope(provider);
    const login = await inspect(target, signal);
    const active = login.state === "starting" || login.state === "running";
    ownerModels.delete(provider);
    switch (command.action) {
      case "connect":
        if (active) throw new SignInRefusal("conflict");
        if (!release.signIn.login) throw new SignInRefusal("conflict");
        await stopScope(target, signal);
        await launch(target, randomUUID(), now() + OWNER_LOGIN_MS, signal);
        break;
      case "answer": {
        const shown = login.state === "running" ? await challenge(target, false, signal) : undefined;
        if (shown?.challenge?.kind !== "url" || !shown.challenge.acceptsCode) throw new SignInRefusal("conflict");
        await answer(target, command.code, signal);
        break;
      }
      case "key":
        if (!acceptsHostKey(provider, release) || active) throw new SignInRefusal("conflict");
        // Pi's key names the variable it is for (NAME=value), one of the allowed key variables.
        if (release.signIn.key === AGENT_NAMED_KEY && !parseNamedAgentKey(command.key)) throw new SignInRefusal("conflict");
        await kube.ensureClaim(target.claim, signal);
        await saveKey(target, command.key, signal);
        await setOwnerSignedIn(target, release.version, signal);
        break;
      case "disconnect":
        await stopScope(target, signal);
        await wipe(target, signal);
        await setOwnerSignedIn(target, undefined, signal);
        break;
    }
    return ownerStatus(provider, signal);
  }

  async function answer(target: Scope, code: string, signal: AbortSignal) {
    const bytes = Buffer.from(`${code}\r`, "utf8");
    const written = await exec(target.name, ["/bin/sh", "-c", WRITE_ANSWER, "ownbot", String(bytes.length)], bytes, 0, signal)
      .catch(() => ({ ok: false }));
    if (!written.ok) throw new SignInRefusal("conflict");
  }

  async function ownerModelsOf(provider: ProviderId, signal: AbortSignal) {
    const release = signedIn(provider);
    if (!release) throw new SignInRefusal("unavailable");
    const cached = ownerModels.get(provider);
    if (cached && cached.version === release.version && cached.expiresAt > now()) return cached.value;
    const value = await listModels(scope(provider), signal);
    ownerModels.set(provider, { version: release.version, expiresAt: now() + MODEL_CACHE_MS, value });
    return value;
  }

  // Members: the supervisor's /providers/personal routes (apps/supervisor/src/personal-provider-login.ts).

  function available(): ProviderId[] {
    return PERSONAL_SIGN_IN_PROVIDERS.filter((provider) => {
      const release = signedIn(provider);
      return release && Boolean(release.signIn.login || release.signIn.key);
    });
  }

  async function personalCommand(provider: ProviderId, command: PersonalProviderExecutorCommand, caller: AbortSignal): Promise<PersonalProviderExecutorResult> {
    if (!available().includes(provider)) return { state: "failed" };
    const target = scope(provider, command.home);
    const signal = AbortSignal.any([caller, AbortSignal.timeout(START_MS + HELPER_MS)]);
    if (command.action === "remove") {
      await stopScope(target, signal);
      await kube.removeClaim(target.claim, signal);
      personalModels.delete(target.claim.name);
      return { state: "failed" };
    }
    if (now() >= command.expiresAt || command.expiresAt - now() > PERSONAL_PROVIDER_LOGIN_TTL_MS) return { state: "failed" };
    const { signIn } = target.release;
    const login = await inspect(target, signal);
    if (login.pod && login.flowId !== command.flowId) {
      if (login.state !== "failed" && login.state !== "succeeded") throw new SignInRefusal("not_found");
      await stopScope(target, signal);
      login.state = "none";
      delete login.pod;
    }
    const keyOnly = !signIn.login && Boolean(signIn.key);
    const keyChallenge = { state: "connecting" as const, challenge: { kind: "key" as const, named: signIn.key === AGENT_NAMED_KEY } };
    if (keyOnly) {
      const claim = await kube.readClaim(target.claim, signal);
      const saved = claim?.metadata?.annotations?.[KEY_FLOW] === command.flowId;
      switch (command.action) {
        case "start":
        case "poll":
          return saved ? { state: "ready" } : keyChallenge;
        case "confirm":
          return { state: saved ? "ready" : "failed" };
        case "answer":
          throw new SignInRefusal("conflict");
        case "save_key": {
          if (saved) throw new SignInRefusal("conflict");
          if (signIn.key === AGENT_NAMED_KEY && !parseNamedAgentKey(command.key)) return { state: "failed" };
          const home = await kube.ensureClaim(target.claim, signal);
          await saveKey(target, command.key, signal);
          await kube.annotateClaim(home, KEY_FLOW, command.flowId, signal).catch((error: unknown) => {
            throw error instanceof SandboxInUseError ? new SignInRefusal("conflict") : error;
          });
          return { state: now() < command.expiresAt ? "ready" : "failed" };
        }
      }
    }
    if (command.action === "start" && login.state === "none") {
      try {
        await launch(target, command.flowId, command.expiresAt, signal);
      } catch (error) {
        await stopScope(target, AbortSignal.timeout(10_000)).catch(() => {});
        if (error instanceof SignInRefusal && error.code === "conflict") throw error;
        return { state: "failed" };
      }
      return { state: "connecting" };
    }
    if (login.state === "none") return { state: "failed" };
    if (command.action === "save_key") throw new SignInRefusal("conflict");
    if (login.state === "failed") {
      await stopScope(target, signal);
      return { state: "failed" };
    }
    if (command.action === "confirm") {
      if (login.state !== "succeeded") return { state: "failed" };
      // A confirmed home outlives the flow: only unconfirmed homes are removed when a flow expires.
      await stopScope(target, signal);
      return { state: "ready" };
    }
    if (login.state === "succeeded") return { state: now() < command.expiresAt ? "ready" : "failed" };
    if (login.state === "starting") {
      if (command.action === "answer") throw new SignInRefusal("conflict");
      return { state: "connecting" };
    }
    const shown = await challenge(target, true, signal);
    if (command.action === "answer") {
      if (shown.answered || shown.challenge?.kind !== "url" || !shown.challenge.acceptsCode) throw new SignInRefusal("conflict");
      await answer(target, command.code, signal);
      return { state: "connecting" };
    }
    return shown.challenge ? { state: "connecting", challenge: shown.challenge } : { state: "connecting" };
  }

  async function personalModelsOf(provider: ProviderId, home: PersonalProviderHome, signal: AbortSignal) {
    if (!available().includes(provider)) throw new SignInRefusal("not_found");
    const target = scope(provider, home);
    if (!await kube.readClaim(target.claim, signal)) throw new SignInRefusal("not_found");
    const cached = personalModels.get(target.claim.name);
    if (cached && cached.version === target.release.version && cached.expiresAt > now()) return cached.value;
    const value = await listModels(target, signal);
    personalModels.set(target.claim.name, { version: target.release.version, expiresAt: now() + MODEL_CACHE_MS, value });
    return value;
  }

  /** Removes expired sign-in pods, after an API restart too. An unconfirmed member home goes with its flow. */
  async function sweep(signal = AbortSignal.timeout(60_000)) {
    let cursor: string | undefined;
    for (const [key, entry] of ownerModels) if (entry.expiresAt <= now()) ownerModels.delete(key);
    for (const [key, entry] of personalModels) if (entry.expiresAt <= now()) personalModels.delete(key);
    do {
      const page: Kubernetes.V1PodList = await kube.api(signal, ({ core }, opts) => core.listNamespacedPod({
        namespace: options.namespace, labelSelector: `${DEPLOYMENT}=${options.deployment},${SIGN_IN}`, limit: 200, ...(cursor ? { _continue: cursor } : {}),
      }, opts));
      for (const pod of page.items) {
        const expiresAt = Number(pod.metadata?.annotations?.[EXPIRES]);
        if (expiresAt > now()) continue;
        await discard(pod, signal);
        const { labels: found, name } = pod.metadata ?? {};
        if (found?.[SIGN_IN] !== "personal" || found[COMPONENT] !== LOGIN || name !== found[SCOPE] || !found[HOME_CLAIM]) continue;
        const claim = await kube.read(() => kube.api(signal, ({ core }, opts) => core.readNamespacedPersistentVolumeClaim(kube.location(found[HOME_CLAIM]!), opts)));
        const { uid, resourceVersion } = claim?.metadata ?? {};
        if (!uid || !resourceVersion || claim?.metadata?.labels?.[DEPLOYMENT] !== options.deployment ||
            claim.metadata.labels[CLAIM_KIND] !== "personal-home") continue;
        await kube.read(() => kube.api(signal, ({ core }, opts) => core.deleteNamespacedPersistentVolumeClaim({
          ...kube.location(found[HOME_CLAIM]!), body: { preconditions: { uid, resourceVersion } },
        }, opts)));
      }
      cursor = page.metadata?._continue || undefined;
    } while (cursor);
  }

  const refusal = (error: unknown) => {
    const code = error instanceof SignInRefusal ? error.code : error instanceof SandboxInUseError ? "conflict" : "unavailable";
    return Response.json({ error: code }, { status: code === "not_found" ? 404 : code === "conflict" ? 409 : code === "failed" ? 502 : 503 });
  };
  const body = async (request: Request) => request.json().catch(() => undefined) as Promise<unknown>;
  const providerOf = (value: string | undefined) => {
    const parsed = ProviderIdSchema.safeParse(value);
    if (!parsed.success) throw new SignInRefusal("not_found");
    return parsed.data;
  };
  const input = <T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new SignInRefusal("not_found");
    return parsed.data;
  };
  const route = (handle: (request: Request, path: string[], signal: AbortSignal) => Promise<unknown>): typeof globalThis.fetch =>
    async (resource, init) => {
      const request = new Request(resource, init);
      try {
        const path = new URL(request.url).pathname.split("/").filter(Boolean);
        return Response.json(await handle(request, path, request.signal));
      } catch (error) {
        return refusal(error);
      }
    };

  if (settings.sweepEveryMs !== 0) {
    void sweep().catch(() => {});
    setInterval(() => void sweep().catch(() => {}), settings.sweepEveryMs ?? 30_000).unref();
  }

  return {
    /** Providers with in-app sign-in on this cluster. */
    supports: (provider: ProviderId) => Boolean(signedIn(provider)),
    sweep,
    /** The supervisor's owner provider routes (provider-settings service). */
    owner: route(async (request, path, signal) => {
      const [root, id, detail, last] = path;
      if (root !== "providers") throw new SignInRefusal("not_found");
      if (request.method === "GET" && path.length === 1) {
        return { providers: await Promise.all(ProviderIdSchema.options.map((provider) => ownerStatus(provider, signal))) };
      }
      if (request.method === "GET" && detail === "models" && path.length === 3) return ownerModelsOf(providerOf(id), signal);
      if (request.method === "GET" && id === "claude" && detail === "offline" && last === "models") return ownerModelsOf("claude", signal);
      if (request.method === "POST" && path.length === 2) return ownerCommand(providerOf(id), input(ProviderCommandSchema, await body(request)), signal);
      throw new SignInRefusal("conflict");
    }),
    /** The supervisor's member provider routes (personal provider executor). */
    personal: route(async (request, path, signal) => {
      const [root, personal, id, detail, last] = path;
      if (root !== "providers" || personal !== "personal") throw new SignInRefusal("not_found");
      if (request.method === "GET" && path.length === 2) return available();
      const provider = providerOf(id);
      if (request.method === "POST" && path.length === 3) return personalCommand(provider, input(PersonalProviderExecutorCommandSchema, await body(request)), signal);
      if (request.method === "POST" && detail === "models" && path.length === 4) {
        return personalModelsOf(provider, input(PersonalProviderHomeSchema, await body(request)), signal);
      }
      if (request.method === "POST" && detail === "usage" && last === "read") {
        input(PersonalProviderHomeSchema, await body(request));
        return { windows: [] };
      }
      throw new SignInRefusal("not_found");
    }),
  };
}
