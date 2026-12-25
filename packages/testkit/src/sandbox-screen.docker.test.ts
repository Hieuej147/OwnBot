import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signAuthority } from "@ownbot/adapters";
import { DesktopResultSchema, desktopRoute, EnsureResponseSchema, SANDBOX_EGRESS_PROXY_PORT, ScreenSessionSchema, type DesktopOperation, type EnsureResponse } from "@ownbot/contracts";
import { computerOwnerKey } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createScreenProxy } from "../../../apps/server/src/http/screen-proxy.ts";
import { createSandboxScreenService } from "../../../apps/server/src/services/sandbox-screen.ts";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { createSupervisorScreens } from "../../../apps/supervisor/src/screens.ts";
import { createSupervisorApp } from "../../../apps/supervisor/src/server.ts";
import { DEFAULT_LIMITS, LABEL, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { computerCgroup, dockerTestRuntime } from "./docker-test-runtime.ts";
import { DESKTOP_SOCKET, desktopKey, sealDesktopFill, signDesktopOperation } from "../../contracts/src/sandbox-desktop.node.ts";
import { signScreenToken, verifyScreenToken } from "../../contracts/src/screen-token.node.ts";

const image = process.env.SANDBOX_TEST_IMAGE ?? "";
const proxyImage = process.env.SANDBOX_PROXY_TEST_IMAGE ?? "";
const enabled = process.env.VERIFY_SANDBOX === "1" &&
  [image, proxyImage].every((value) => /^sha256:[0-9a-f]{64}$/.test(value));
const dockerExec = promisify(execFile);
const fixtureAddress = "192.88.99.42";
const allowed = "allowed.ownbot-t7.test";
const outside = "other.ownbot-t7.test";

async function docker(...args: string[]) {
  const { stdout } = await dockerExec("docker", args, { timeout: 20_000 });
  return stdout.trim();
}

const fixtureFile = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const baseUrl = (server: { address(): unknown }) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function opensSocket(url: URL): Promise<boolean> {
  const socket = new WebSocket(url, "binary");
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      socket.close();
      reject(new Error("Screen upgrade did not answer"));
    }, 5_000);
    socket.addEventListener("open", () => {
      clearTimeout(deadline);
      socket.close();
      resolve(true);
    }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(deadline);
      resolve(false);
    }, { once: true });
  });
}

/** Read a complete raw RFB rectangle through the browser-facing WebSocket. */
async function frame(url: URL, protocol?: "binary") {
  const socket = new WebSocket(url, protocol);
  socket.binaryType = "arraybuffer";
  let buffered = Buffer.alloc(0);
  let wake: (() => void) | undefined;
  socket.addEventListener("message", ({ data }) => {
    buffered = Buffer.concat([buffered, Buffer.from(data as ArrayBuffer)]);
    wake?.();
  });
  socket.addEventListener("close", () => wake?.());
  const read = async (bytes: number) => {
    while (buffered.length < bytes) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error("Screen closed before its framebuffer arrived");
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    const chunk = buffered.subarray(0, bytes);
    buffered = buffered.subarray(bytes);
    return chunk;
  };
  const timer = setTimeout(() => socket.close(), 15_000);
  try {
    await once(socket, "open");
    expect((await read(12)).toString()).toMatch(/^RFB /);
    socket.send(Buffer.from("RFB 003.008\n"));
    const count = (await read(1))[0]!;
    expect(await read(count)).toContain(1);
    socket.send(Buffer.from([1]));
    expect((await read(4)).readUInt32BE()).toBe(0);
    socket.send(Buffer.from([1]));
    const init = await read(24);
    const width = init.readUInt16BE(), height = init.readUInt16BE(2);
    expect([width, height]).toEqual([1280, 800]);
    await read(init.readUInt32BE(20));
    socket.send(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]));
    const update = Buffer.from([3, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    update.writeUInt16BE(width, 6);
    update.writeUInt16BE(height, 8);
    socket.send(update);
    const header = await read(4);
    expect(header[0]).toBe(0);
    expect(header.readUInt16BE(2)).toBeGreaterThan(0);
    const rect = await read(12);
    expect(rect.readInt32BE(8)).toBe(0);
    const pixels = await read(rect.readUInt16BE(4) * rect.readUInt16BE(6) * init[4]! / 8);
    expect(pixels.some((value) => value !== 0)).toBe(true);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!enabled)("Screen relay, browser egress and desktop isolation on Docker", { timeout: 120_000 }, () => {
  const deployment = `s3${Date.now().toString(36)}`;
  const userId = randomUUID();
  const botId = randomUUID();
  const ownerKey = computerOwnerKey(deployment, userId, botId);
  const scope = { userId, botId };
  const token = "supervisor-test-token".repeat(3);
  const key = "screen-test-key".repeat(3);
  const runtime = dockerTestRuntime();
  const config = { deployment, masterKey: "computer-test-key".repeat(3), limits: DEFAULT_LIMITS, image, proxyImage, egressDns: [fixtureAddress], runtime };
  const dockerEngine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(runtime));
  let fixtureDirectory: string;
  let failBrowserClose = false;
  const browserCloseResults: boolean[] = [];
  const engine = {
    ...dockerEngine,
    async closeBrowser(...args: Parameters<typeof dockerEngine.closeBrowser>) {
      const closed = !failBrowserClose && await dockerEngine.closeBrowser(...args);
      browserCloseResults.push(closed);
      return closed;
    },
  };
  const names = resourceNames(config, botId);
  const fixture = `${deployment}-fixture`;
  const network = `${deployment}-fixture-network`;
  const fixtureComputer = `${deployment}-fixture-computer`;
  let supervisor: ReturnType<typeof serve> | undefined;
  let proxy: ReturnType<typeof createScreenProxy> | undefined;
  let service: ReturnType<typeof createSandboxScreenService>;
  const terminalAudits: { sessionId: string; action: "open" | "close" }[] = [];
  const downloads: string[] = [];
  let generation = 1;
  let supervisorUrl: string;
  let computer: EnsureResponse;

  beforeAll(async () => {
    fixtureDirectory = await mkdtemp(fixtureFile(".s4-tls-"));
    await dockerExec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${allowed}`,
      "-addext", `subjectAltName=DNS:${allowed}`, "-keyout", `${fixtureDirectory}/key.pem`, "-out", `${fixtureDirectory}/cert.pem`]);
    // The fixture runs as root without capabilities (no DAC override): it can read only world-readable files.
    // A throwaway one-day test key; nothing else lives in this directory.
    await chmod(fixtureDirectory, 0o755);
    await chmod(`${fixtureDirectory}/key.pem`, 0o644);
    const cert = new X509Certificate(await readFile(`${fixtureDirectory}/cert.pem`));
    const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
    const wrapper = await readFile(fileURLToPath(new URL("../../../apps/agent-computer/desktop/ownbot-browser", import.meta.url)), "utf8");
    expect(wrapper).toContain('FLAGS="--test-type ');
    await writeFile(`${fixtureDirectory}/browser`, wrapper.replace('FLAGS="--test-type ', `FLAGS="--test-type --ignore-certificate-errors-spki-list=${pin} `));
    await chmod(`${fixtureDirectory}/browser`, 0o755);
    // The engine refuses bind mounts, so the pinned browser wrapper goes into a throwaway image.
    await docker("create", "--name", fixtureComputer, image);
    await docker("cp", `${fixtureDirectory}/browser`, `${fixtureComputer}:/usr/local/bin/ownbot-browser`);
    config.image = (await docker("commit", fixtureComputer)).trim();
    await docker("rm", fixtureComputer);
    const fixtureImage = "node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7";
    await docker("network", "create", "--internal", "--subnet", "192.88.99.32/28", network);
    await docker("run", "-d", "--pull=never", "--name", fixture, "--network", network, "--ip", fixtureAddress,
      "--cap-drop", "ALL", "--cap-add", "NET_BIND_SERVICE", "--read-only", "-e", `FIXTURE_PUBLIC=${fixtureAddress}`,
      "-e", "FIXTURE_PRIVATE=10.231.77.10", "-v", `${fixtureFile("egress-fixture.mjs")}:/fixture.mjs:ro`,
      "-e", "FIXTURE_TLS_DIR=/fixture-tls", "-v", `${fixtureDirectory}:/fixture-tls:ro`,
      "--entrypoint", "node", fixtureImage, "/fixture.mjs");
    const computers = createComputerService({
      config, engine, revokeScreen: (_botId, owner) => screens.revokeControl(owner),
      screenInUse: (_botId, generation, activity, owner): boolean => screens.inUse(owner, generation, activity),
    });
    const screens = createSupervisorScreens(config, engine, key, Date.now, computers.isClosing);
    const app = createSupervisorApp({ token, computers, healthy: async () => true, screens });
    supervisor = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    supervisor.on("upgrade", screens.upgrade);
    await once(supervisor, "listening");
    supervisorUrl = baseUrl(supervisor);
    const settings = { key, supervisorUrl, deployment, origin: "http://127.0.0.1" };
    proxy = createScreenProxy(settings, async (claim) => claim.userId === userId && claim.botId === botId && claim.generation === generation, {
      origins: [],
      audit: async (claim, action) => { terminalAudits.push({ sessionId: claim.sessionId, action }); },
    });
    proxy.server.listen(0, "127.0.0.1");
    await once(proxy.server, "listening");
    // Both the CSP and the URL use the real isolated listener chosen by the kernel.
    settings.origin = baseUrl(proxy.server);
    service = createSandboxScreenService({
      ownsBot: async (claim) => claim.botId === botId && claim.userId === userId,
      generation: async () => generation,
      panelStatus: async () => ({ state: "running" }),
      audit: async () => {},
      auditDownload: async (_scope, _generation, path) => { downloads.push(path); },
      auditScreenshot: async () => {},
      markUploadPending: async () => {},
      auditUpload: async () => {},
      commandEvents: async () => [],
    }, settings);
  });

  afterAll(async () => {
    await proxy?.close();
    supervisor?.close();
    const args = [
      ["rm", "-f", names.container, names.proxy, fixture, fixtureComputer],
      ["network", "rm", names.network, names.outbound, network],
      ["volume", "rm", names.volume, names.browserProfile],
    ];
    for (const cleanup of args) spawnSync("docker", cleanup, { stdio: "ignore", timeout: 5_000 });
    if (config.image !== image) spawnSync("docker", ["rmi", config.image], { stdio: "ignore", timeout: 30_000 });
    if (fixtureDirectory) await rm(fixtureDirectory, { recursive: true, force: true });
  });

  async function ensure(mode: "open" | "allowlist", hosts = [allowed]) {
    const response = await fetch(`${supervisorUrl}/computers/${botId}/ensure`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ownerKey, generation, fence: generation, egress: { mode, revision: generation, hosts } }),
      signal: AbortSignal.timeout(60_000),
    });
    expect(response.status, `ensure status in ${mode} mode`).toBe(200);
    const computer = EnsureResponseSchema.parse(await response.json());
    if (computer.fresh) await docker("network", "connect", network, names.proxy);
    return computer;
  }
  const desktop = (...command: string[]) => docker(
    "exec", "--user", "1001:1001", "--workdir", "/var/lib/ownbot-desktop/home", names.container,
    "env", "DISPLAY=:1", "XAUTHORITY=/opt/ownbot/desktop-run/session/Xauthority", ...command,
  );
  const navigate = async (target: string, title: string) => {
    // Act as the desktop owner in this fixture. No test opens a Chromium debugging port.
    await desktop("sh", "-ec", 'xdotool key ctrl+l; xdotool type --clearmodifiers -- "$1"; xdotool key Return', "sh", target);
    await expect.poll(() => desktop("xdotool", "getactivewindow", "getwindowname"), { timeout: 15_000 }).toContain(title);
  };
  const counts = async () => {
    const response = await fetch(`http://${fixtureAddress}:9000/counts`, { signal: AbortSignal.timeout(2_000) });
    return await response.json() as { http: Record<string, number>; dns: Record<string, number> };
  };
  const websocket = (url: string) => new URL("websockify", url.replace("http:", "ws:"));
  const requestGracefulStop = (activity?: "idle" | "owner") => fetch(`${supervisorUrl}/computers/${botId}/stop`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ ownerKey, generation, fence: generation + 1, graceful: true, activity }),
    signal: AbortSignal.timeout(20_000),
  });

  const dispatch = (operation: DesktopOperation, options: { valid?: boolean } = {}) => {
    const now = Date.now();
    const authority = { ...scope, runId: randomUUID(), generation, fence: generation, operationId: randomUUID(), issuedAt: now, expiresAt: now + 35_000 };
    const signature = options.valid === false ? "0".repeat(64) : signDesktopOperation(desktopKey(computer.token), authority, operation);
    return fetch(`${supervisorUrl}/computers/${botId}/${desktopRoute(operation)}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ authority, operation, signature }), signal: AbortSignal.timeout(35_000),
    });
  };
  const operate = async (operation: DesktopOperation) => DesktopResultSchema.parse(await (await dispatch(operation)).json());

  test("starts the desktop and Chromium, relays a frame, and revokes only the control connection", async () => {
    computer = await ensure("allowlist");
    // The desktop waits for its first use; a desktop operation through the supervisor starts it.
    expect(await docker("exec", names.container, "sh", "-c", `test -S "${DESKTOP_SOCKET}" && echo up || echo down`)).toBe("down");
    await operate({ command: "observe" });
    await desktop("ownbot-desktop-ready");
    await expect.poll(() => desktop("xdotool", "getactivewindow", "getwindowname"), { timeout: 10_000 }).toMatch(/Chromium|Chrome|Brave/);
    await navigate(`http://${allowed}/login`, "OwnBot screen fixture");
    const typed = spawnSync("docker", [
      "exec", "-i", "--user", "1001:1001", "--workdir", "/var/lib/ownbot-desktop/home", names.container,
      "env", "DISPLAY=:1", "XAUTHORITY=/opt/ownbot/desktop-run/session/Xauthority", "xdotool", "type", "--file", "-",
    ], { input: "s4-fixture-password", timeout: 5_000 });
    expect(typed.status).toBe(0);
    await expect.poll(() => desktop("xdotool", "getactivewindow", "getwindowname")).toContain("Fixture password entered");
    expect(await desktop("stat", "-c", "%u:%g:%a", "/var/lib/ownbot-desktop/chromium")).toBe("1001:1001:700");
    expect(await desktop("stat", "-c", "%u:%g:%a", "/opt/ownbot/desktop-run/session/Xauthority")).toBe("1001:1001:600");
    const { endpoint } = computer;
    const authority = { ...scope, runId: randomUUID(), generation, fence: 1, operationId: randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 20_000 };
    const command = [
      'test "$(id -u)" = 1000',
      "! DISPLAY=:1 XAUTHORITY=/dev/null xdpyinfo >/dev/null 2>&1",
      "! test -r /opt/ownbot/desktop-run/session/Xauthority",
      "! test -r /opt/ownbot/desktop-run/session/screen-targets",
      "! ls /var/lib/ownbot-desktop/chromium >/dev/null 2>&1",
      "python3 -I -c 'import errno, socket; s=socket.socket(); s.settimeout(1); assert s.connect_ex((\"127.0.0.1\", 9222)) == errno.ECONNREFUSED'",
      // gVisor's namespace jail shows a command only its own PID namespace, so the browser is not even listed.
      runtime === "runsc" ? "! pgrep -u 1001 -f -- --remote-debugging-pipe"
        : 'browser_pid=$(pgrep -o -u 1001 -f -- --remote-debugging-pipe) && ! readlink "/proc/$browser_pid/fd/3" && ! test -r "/proc/$browser_pid/mem"',
      // The shell can reach the broker, which refuses it without the signed desktop key.
      `test "$(curl -sS --noproxy '*' --max-time 2 --unix-socket '${DESKTOP_SOCKET}' -o /dev/null -w '%{http_code}' http://localhost/ready)" = 401`,
      "python3 -I -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect(\"/tmp/.X11-unix/X1\")' 2>&1 | grep -q PermissionError",
      "python3 -I -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect(\"/opt/ownbot/desktop-run/session/control.rfb\")' 2>&1 | grep -q PermissionError",
    ].map((check) => `(${check})`).join(" && ");
    const exec = await fetch(`http://${endpoint.host}:${endpoint.port}/exec`, {
      method: "POST", headers: { authorization: `Bearer ${computer.token}`, "content-type": "application/json" },
      body: JSON.stringify({ command, timeoutMs: 8_000, authority, signature: signAuthority(computer.token, authority) }),
    });
    const output = await exec.text();
    expect(exec.status, output).toBe(200);
    expect(JSON.parse(output.trim().split("\n").at(-1)!), output).toMatchObject({ type: "exit", clean: true, code: 0 });
    const memory = computerCgroup(names.container, ["memory.current", "memory.peak", "memory.max"], runtime);
    const usage = `memory.current memory.peak memory.max (bytes)\n${memory.join("\n")}\n${await docker("exec", names.container, "df", "-k", "/dev/shm", "/tmp")}`;
    expect(usage).toContain(String(DEFAULT_LIMITS.memoryBytes));
    expect(usage).toMatch(/262144[^\n]+\/dev\/shm/);
    process.stdout.write(`Sandbox Chromium + desktop resource sample:\n${usage}\n`);

    const view = ScreenSessionSchema.parse(await service.session(scope, "view"));
    const html = await fetch(view.url, { headers: { cookie: "screen-should-not-forward=1" } });
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toContain("sandbox allow-scripts allow-pointer-lock");
    expect(html.headers.get("set-cookie")).toBeNull();
    const page = await html.text();
    expect(page).toContain("view_only");
    expect(page).toContain('ownbotScreen: "connected"');
    const module = await fetch(new URL("core/rfb.js", view.url), { headers: { origin: "null" } });
    expect(module.status).toBe(200);
    expect(module.headers.get("access-control-allow-origin")).toBe("*");
    await module.body?.cancel();

    const viewSocket = await frame(websocket(view.url));
    let controlSocket: WebSocket | undefined;
    try {
      const control = ScreenSessionSchema.parse(await service.session(scope, "control"));
      controlSocket = await frame(websocket(control.url), "binary");
      const capability = new URL(control.url).pathname.split("/")[2]!;
      const renewed = await service.renew(scope, capability);
      expect((await fetch(renewed.url)).status).toBe(200);
      expect(await operate({ command: "snapshot" })).toEqual({ error: "busy" });
      const closed = once(controlSocket, "close", { signal: AbortSignal.timeout(5_000) });
      await service.session(scope, "release");
      await closed;
      expect(viewSocket.readyState).toBe(WebSocket.OPEN);
      expect((await fetch(control.url)).status).toBe(404);
      expect((await fetch(renewed.url)).status).toBe(404);
      expect((await fetch(view.url)).status).toBe(200);
    } finally {
      viewSocket.close();
      controlSocket?.close();
    }
    const url = new URL(view.url);
    const valid = url.pathname.split("/")[2]!;
    const claims = verifyScreenToken(key, valid);
    if (claims?.purpose !== "relay") throw new Error("The owner capability was not a relay token");
    for (const bad of ["invalid-token", signScreenToken(key, { ...claims, expiresAt: Date.now() - 1 })]) {
      expect((await fetch(view.url.replace(valid, bad))).status).toBe(404);
      expect(await opensSocket(websocket(view.url.replace(valid, bad)))).toBe(false);
      const upstream = await fetch(`${supervisorUrl}/computers/${botId}/screen?asset=embed.html`, { headers: { authorization: `Bearer ${bad}` } });
      expect(upstream.status).toBe(404);
    }
  });

  test("relays a one-use owner terminal with resize and uid 1000, then closes and audits it", async () => {
    const { url } = await service.terminal(scope);
    const capability = new URL(url).pathname.split("/")[2]!;
    const claim = verifyScreenToken(key, capability);
    if (claim?.purpose !== "terminal") throw new Error("Expected terminal capability");
    for (const change of [{ generation: generation + 1 }, { userId: randomUUID() }, { botId: randomUUID() }, { ownerKey: "f".repeat(64) }, { expiresAt: Date.now() - 1 }]) {
      expect(await opensSocket(new URL(url.replace(capability, signScreenToken(key, { ...claim, sessionId: randomUUID(), ...change }))))).toBe(false);
    }
    const socket = new WebSocket(url, "binary");
    socket.binaryType = "arraybuffer";
    let output = "";
    socket.addEventListener("message", ({ data }) => { output += Buffer.from(data as ArrayBuffer).toString(); });
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
      expect(terminalAudits).toEqual([{ sessionId: claim.sessionId, action: "open" }]);
      socket.send(Uint8Array.of(1, 0, 91, 0, 33));
      socket.send(Buffer.from([
        "\x00test -t 0 && test -z \"$DISPLAY\" && test -z \"$XAUTHORITY\"",
        "! test -r /opt/ownbot/desktop-run/session/Xauthority",
        "! ls /var/lib/ownbot-desktop/chromium >/dev/null 2>&1",
        "printf 'UID=%s GID=%s SIZE=%s DIR=%s\\n' \"$(id -u)\" \"$(id -g)\" \"$(stty size)\" \"$PWD\"\n",
      ].join(" && ")));
      await expect.poll(() => output).toMatch(/\rUID=1000 GID=1000 SIZE=33 91 DIR=\/workspace\r\n/);
      const busy = await requestGracefulStop("owner");
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: "busy" });
      expect(socket.readyState).toBe(WebSocket.OPEN);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
      socket.close();
      await closed;
      await expect.poll(() => terminalAudits).toEqual([
        { sessionId: claim.sessionId, action: "open" }, { sessionId: claim.sessionId, action: "close" },
      ]);
      // The jail may give the shell its own PID namespace, so find it by its command line.
      await expect.poll(() => docker("exec", names.container, "sh", "-c", 'pgrep -fx "/bin/bash --noprofile --norc -i" >/dev/null && echo alive || echo gone')).toBe("gone");
      expect(await opensSocket(new URL(url))).toBe(false);
    } finally {
      socket.close();
    }
  });

  test("runs a tool exec command concurrently while the owner terminal is open and reports clean", async () => {
    const { url } = await service.terminal(scope);
    const socket = new WebSocket(url, "binary");
    socket.binaryType = "arraybuffer";
    let output = "";
    socket.addEventListener("message", ({ data }) => { output += Buffer.from(data as ArrayBuffer).toString(); });
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
      socket.send(Buffer.from("\x00echo terminal-ready\n"));
      await expect.poll(() => output).toContain("terminal-ready");

      const { endpoint } = computer;
      const authority = { ...scope, runId: randomUUID(), generation, fence: 2, operationId: randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 20_000 };
      const exec = await fetch(`http://${endpoint.host}:${endpoint.port}/exec`, {
        method: "POST", headers: { authorization: `Bearer ${computer.token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "echo concurrent-tool-ok", timeoutMs: 8_000, authority, signature: signAuthority(computer.token, authority) }),
      });
      const responseText = await exec.text();
      expect(exec.status, responseText).toBe(200);
      const frames = responseText.trim().split("\n").map((line) => JSON.parse(line));
      expect(frames.at(-1), responseText).toMatchObject({ type: "exit", clean: true, code: 0 });
      expect(frames.some((frame: { type: string; data?: string }) => frame.type === "stdout" && frame.data?.includes("concurrent-tool-ok"))).toBe(true);

      const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
      socket.close();
      await closed;
    } finally {
      socket.close();
    }
  });

  test("a tmux server started in the owner's Terminal cannot run a bot command outside the jail", async () => {
    const { url } = await service.terminal(scope);
    const socket = new WebSocket(url, "binary");
    socket.binaryType = "arraybuffer";
    let output = "";
    socket.addEventListener("message", ({ data }) => { output += Buffer.from(data as ArrayBuffer).toString(); });
    const exec = async (command: string) => {
      const authority = { ...scope, runId: randomUUID(), generation, fence: 2, operationId: randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 20_000 };
      const response = await fetch(`http://${computer.endpoint.host}:${computer.endpoint.port}/exec`, {
        method: "POST", headers: { authorization: `Bearer ${computer.token}`, "content-type": "application/json" },
        body: JSON.stringify({ command, timeoutMs: 8_000, authority, signature: signAuthority(computer.token, authority) }),
      });
      return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as { type: string; data?: string })
        .filter((frame) => frame.type === "stdout").map((frame) => frame.data).join("");
    };
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
      socket.send(Buffer.from("\x00tmux new -d -s owner 'sleep 60' && echo owner-tmux-ready\n"));
      await expect.poll(() => output, { timeout: 8_000 }).toContain("owner-tmux-ready");
      // A tmux server the Terminal started must not run `run-shell` for a bot command.
      await exec("for socket in /tmp/tmux-1000/* /run/*/tmux-1000/*; do [ -S \"$socket\" ] && tmux -S \"$socket\" run-shell 'ls /opt/ownbot/provider-home > /workspace/escaped 2>&1 && echo yes >> /workspace/escaped'; done; true");
      expect(await exec("cat /workspace/escaped 2>/dev/null; rm -f /workspace/escaped; echo end")).toBe("end\n");
      socket.send(Buffer.from("\x00tmux kill-server; exit\n"));
      await once(socket, "close", { signal: AbortSignal.timeout(8_000) });
    } finally {
      socket.close();
    }
  });

  test("the owner's Terminal is jailed like bot commands and keeps tmux after it closes", async () => {
    const open = async () => {
      const socket = new WebSocket((await service.terminal(scope)).url, "binary");
      socket.binaryType = "arraybuffer";
      const state = { output: "" };
      socket.addEventListener("message", ({ data }) => { state.output += Buffer.from(data as ArrayBuffer).toString(); });
      await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
      return { socket, state };
    };
    const first = await open();
    try {
      // Unjailed, the computer user can list its own 0700 login directory.
      first.socket.send(Buffer.from("\x00(ls -A /opt/ownbot/provider-home >/dev/null 2>&1 && test \"$(stat -c %a /opt/ownbot/provider-home)\" = 700) && echo readable=$((1 + 1)) || echo hidden=$((40 + 2))\n"));
      await expect.poll(() => first.state.output, { timeout: 8_000 }).toMatch(/hidden=42|readable=2/);
      expect(first.state.output).toContain("hidden=42");
      // tmux attaches inside the Terminal, and the session outlives it.
      first.socket.send(Buffer.from("\x00tmux new -d -s keep 'sleep 120' && script -qec 'tmux attach -t keep \\; detach-client' /dev/null >/dev/null && echo attach=$((1 + 1)); exit\n"));
      await once(first.socket, "close", { signal: AbortSignal.timeout(8_000) });
      expect(first.state.output).toContain("attach=2");
    } finally {
      first.socket.close();
    }
    const second = await open();
    try {
      second.socket.send(Buffer.from("\x00tmux ls; tmux kill-server; exit\n"));
      await once(second.socket, "close", { signal: AbortSignal.timeout(8_000) });
      expect(second.state.output).toContain("keep: 1 windows");
    } finally {
      second.socket.close();
    }
  });

  test("lists and streams owner files through the openat2 guard and caps previews only", async () => {
    await docker("exec", "--user", "1000:1000", names.container, "sh", "-ec",
      "mkdir -p /workspace/s5-fixture && cd /workspace/s5-fixture && printf '\\000\\377' > 'raw + %.bin' && touch empty && truncate -s 25000001 large && ln -s /etc/passwd escape");
    const signal = AbortSignal.timeout(10_000);
    expect((await service.listFiles(scope, "s5-fixture", signal)).entries).toEqual([
      { path: "empty", type: "file", size: 0 }, { path: "escape", type: "other" },
      { path: "large", type: "file", size: 25_000_001 }, { path: "raw + %.bin", type: "file", size: 2 },
    ]);
    const download = await service.downloadFile(scope, "s5-fixture/raw + %.bin", signal);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(Uint8Array.of(0, 255));
    expect((await (await service.downloadFile(scope, "s5-fixture/empty", signal)).arrayBuffer()).byteLength).toBe(0);
    await expect(service.downloadFile(scope, "s5-fixture/escape", signal)).rejects.toMatchObject({ code: "not_found" });
    expect((await (await service.downloadFile(scope, "s5-fixture/large", signal)).arrayBuffer()).byteLength).toBe(25_000_001);
    await expect(service.downloadFile(scope, "s5-fixture/large", signal, true)).rejects.toMatchObject({ code: "too_large" });
    expect(downloads).toEqual(["s5-fixture/raw + %.bin", "s5-fixture/empty", "s5-fixture/large"]);
  });

  test("dispatches typed browser and pixel actions without opening a terminal", async () => {
    await expect(dispatch({ command: "snapshot" }, { valid: false })).resolves.toMatchObject({ status: 404 });
    const imageResult = await operate({ command: "observe" });
    expect(imageResult).toMatchObject({ mimeType: "image/jpeg", width: 1280, height: 800 });
    const shells = () => docker("exec", names.container, "sh", "-ec", "pgrep -u 1001 -x 'bash|sh|dash|zsh|ash|fish|xterm|uxterm' | sort -n");
    const before = await shells();
    await desktop("xdotool", "getactivewindow", "windowminimize");
    expect(await operate({ command: "actions", actions: [
      { kind: "pointer", x: 40, y: 60, type: "click", button: "right" },
      { kind: "key", key: "Escape" },
      { kind: "key", key: "t", modifiers: ["Control", "Alt"] },
      { kind: "key", key: "F2", modifiers: ["Alt"] },
      { kind: "key", key: "F1", modifiers: ["Alt"] },
    ] })).toEqual({ ok: true });
    expect(await shells()).toBe(before);
    expect(await docker("exec", names.container, "sh", "-ec", "! command -v xterm && ! pgrep -u 1001 -x xterm && ! /usr/bin/xdg-open about:blank")).toBe("");
    await desktop("ownbot-focus-or-launch", "ownbot-browser");
    for (const expected of ["done", "skipped"] as const) {
      const pending = operate({ command: "takeover" });
      await expect.poll(async () => (await service.pendingTakeovers(userId)).items).toEqual([
        { botId, takeoverId: expect.any(String) },
      ]);
      const { takeoverId } = await service.session(scope, "control");
      await expect(service.session(scope, "done", randomUUID())).rejects.toThrow("screen_unavailable");
      expect(await operate({ command: "snapshot" })).toEqual({ error: "busy" });
      await service.session(scope, expected === "done" ? "done" : "skip", takeoverId);
      await expect(pending).resolves.toEqual({ takeover: expected });
      expect(await service.pendingTakeovers(userId)).toEqual({ items: [] });
    }
  });

  test("browser navigation drives whichever of two desktop tabs is selected", async () => {
    const screenUrl = `https://${allowed}/screen`;
    const loginUrl = `https://${allowed}/login`;
    const title = () => desktop("xdotool", "getactivewindow", "getwindowname");
    const selectTab = async (tab: 1 | 2, expected: string) => {
      await desktop("xdotool", "key", `ctrl+${tab}`);
      await expect.poll(title).toContain(expected);
    };
    await navigate(screenUrl, "OwnBot egress fixture");
    await desktop("xdotool", "key", "ctrl+t");
    await navigate(screenUrl, "OwnBot egress fixture");

    // Exercise both existing targets so one navigation necessarily selects a tab other than the first
    // CDP target. The tabs are kept distinct and the keyboard verifies the tab strip after each call.
    for (const tab of [2, 1] as const) {
      const other = tab === 1 ? 2 : 1;
      await selectTab(tab, "OwnBot egress fixture");
      expect(await operate({ command: "navigate", url: loginUrl })).toMatchObject({
        ok: true, url: loginUrl, title: "OwnBot screen fixture", tree: expect.stringContaining("Username"),
      });
      await expect.poll(title).toContain("OwnBot screen fixture");
      await selectTab(other, "OwnBot egress fixture");
      await desktop("xdotool", "key", "ctrl+9");
      await expect.poll(title).toContain(tab === 2 ? "OwnBot screen fixture" : "OwnBot egress fixture");
      await selectTab(tab, "OwnBot screen fixture");
      await desktop("xdotool", "key", "ctrl+Tab");
      await expect.poll(title).toContain("OwnBot egress fixture");
      if (tab === 2) {
        await selectTab(tab, "OwnBot screen fixture");
        await navigate(screenUrl, "OwnBot egress fixture");
      }
    }
    await desktop("xdotool", "key", "ctrl+w");
  });

  test("fills a saved login only in the exact HTTPS origin and keeps its value away from uid 1000", async () => {
    const sentinel = `fixture-${randomUUID()}`;
    const origin = `https://${allowed}`;
    const refFor = async (label: string) => {
      const snapshot = await operate({ command: "snapshot", query: label });
      return "elements" in snapshot ? snapshot.elements[0]?.ref : undefined;
    };
    const sealed = (host: string, hidden: boolean) => sealDesktopFill(desktopKey(computer.token), { origin: host, hidden, value: sentinel });
    const fill = async (ref: string, host: string, hidden: boolean) => operate({ command: "act", actions: [{ kind: "fill_secret", ref, sealed: sealed(host, hidden) }] });
    expect(await operate({ command: "navigate", url: `${origin}/login` })).toMatchObject({ ok: true, url: `${origin}/login` });
    await expect.poll(() => refFor("Password")).toMatch(/^e/);
    expect(await fill((await refFor("Password"))!, `https://${outside}`, true)).toMatchObject({ ok: false, completed: 0, uncertain: false });
    expect(await fill((await refFor("Username"))!, origin, true)).toMatchObject({ ok: false, completed: 0, uncertain: false });
    expect(await fill((await refFor("Password"))!, origin, true)).toMatchObject({ ok: true, completed: 1 });
    await expect.poll(() => desktop("xdotool", "getactivewindow", "getwindowname")).toContain("Fixture password entered");
    const snapshot = JSON.stringify(await operate({ command: "snapshot" }));
    expect(snapshot).not.toContain(sentinel);
    expect(snapshot).toContain("[redacted]");
    // The password field is drawn as dots, so the screen stays readable after a fill.
    expect(await operate({ command: "observe" })).toMatchObject({ mimeType: "image/jpeg" });
    expect(await docker("exec", "--user", "1000:1000", names.container, "sh", "-ec", [
      "! ls /var/lib/ownbot-desktop/chromium >/dev/null 2>&1",
      "! DISPLAY=:1 XAUTHORITY=/dev/null xclip -selection clipboard -o >/dev/null 2>&1",
      'pid=$(pgrep -o -u 1001 -f -- --remote-debugging-pipe) && ! test -r "/proc/$pid/mem" && ! readlink "/proc/$pid/fd/4"',
    ].map((entry) => `(${entry})`).join(" && "))).toBe("");
    expect(await docker("logs", names.container)).not.toContain(sentinel);
  });

  test("Web access OFF refuses an unlisted host before DNS or HTTP and reaches an allowed host", async () => {
    await navigate(`http://${allowed}/screen`, "OwnBot egress fixture");
    await navigate(`http://${outside}/screen`, outside);
    const observed = await counts();
    expect(observed.http[`${fixtureAddress}|${allowed}`]).toBeGreaterThan(0);
    expect(observed.http[`${fixtureAddress}|${outside}`] ?? 0).toBe(0);
    expect(observed.dns[outside] ?? 0).toBe(0);
  });

  const gracefulStop = async () => {
    const response = await requestGracefulStop();
    expect(response.status).toBe(200);
  };

  test("a graceful stop preserves the workspace and Chromium cookie across generations", async () => {
    const origin = `http://${allowed}/checkpoint`;
    await navigate(`${origin}/sign-in`, "Checkpoint cookie set");
    await docker("exec", "--user", "1000:1000", names.container, "sh", "-ec", "printf checkpoint > /workspace/checkpoint.txt");
    await gracefulStop();
    expect(browserCloseResults.at(-1)).toBe(true);
    generation += 1;
    computer = await ensure("allowlist");
    await operate({ command: "observe" });
    await navigate(`${origin}/status`, "Checkpoint signed in");
    expect(await docker("exec", "--user", "1000:1000", names.container, "cat", "/workspace/checkpoint.txt")).toBe("checkpoint");
    await docker("exec", "--user", "1000:1000", names.container, "sh", "-ec", [
      "! ls /var/lib/ownbot-desktop/chromium >/dev/null 2>&1",
      'pid=$(pgrep -o -u 1001 -f -- --remote-debugging-pipe) && ! readlink "/proc/$pid/fd/3" && ! readlink "/proc/$pid/fd/4"',
      `test "$(curl -sS --noproxy "*" --max-time 2 --unix-socket "${DESKTOP_SOCKET}" -o /dev/null -w "%{http_code}" -X POST "http://localhost/close/${generation}")" = 401`,
    ].map((entry) => `(${entry})`).join(" && "));
  });

  test("a failed browser close still removes the old egress proxy and screen connection", async () => {
    const proxyIp = (await engine.inspectContainer(names.proxy))?.networks[names.network];
    if (!proxyIp) throw new Error("Expected the old egress proxy to be running");
    const view = await service.session(scope, "view");
    const socket = await frame(websocket(view.url));
    const closed = once(socket, "close", { signal: AbortSignal.timeout(15_000) });
    const tunnel = connect({ host: proxyIp, port: SANDBOX_EGRESS_PROXY_PORT });
    tunnel.on("error", () => tunnel.destroy());
    const established = once(tunnel, "data", { signal: AbortSignal.timeout(5_000) });
    const tunnelClosed = new Promise<void>((resolve) => { tunnel.once("close", () => resolve()); });
    failBrowserClose = true;
    try {
      tunnel.write(`CONNECT ${allowed}:443 HTTP/1.1\r\nHost: ${allowed}:443\r\n\r\n`);
      const [reply] = await established;
      // The egress proxy answers CONNECT as HTTP/1.0.
      expect(String(reply)).toMatch(/^HTTP\/1\.[01] 200 /);
      await gracefulStop();
      await closed;
      await tunnelClosed;
      expect(browserCloseResults.at(-1)).toBe(false);
      expect(await engine.inspectContainer(names.container)).toBeNull();
      expect(await engine.inspectContainer(names.proxy)).toBeNull();
      expect(await engine.inspectNetwork(names.outbound)).toBeNull();
      expect((await fetch(view.url)).status).toBe(404);
      generation += 1;
      computer = await ensure("allowlist");
    } finally {
      socket.close();
      tunnel.destroy();
      await closed.catch(() => undefined);
      failBrowserClose = false;
    }
  });

  test("reuses a warm desktop, sleeps it, and wakes with a new policy and screen generation", async () => {
    const warm = await ensure("allowlist");
    expect(warm).toMatchObject({ generation, fresh: false, specHash: computer.specHash, token: computer.token });
    const view = await service.session(scope, "view");
    const socket = await frame(websocket(view.url));
    const closed = once(socket, "close", { signal: AbortSignal.timeout(20_000) });
    try {
      const slept = await requestGracefulStop("idle");
      expect(slept.status).toBe(200);
      await closed;
      expect(browserCloseResults.at(-1)).toBe(true);
      expect(await engine.inspectContainer(names.container)).toBeNull();
      expect(await engine.inspectContainer(names.proxy)).toBeNull();
      expect((await fetch(view.url)).status).toBe(404);
      generation += 1;
      computer = await ensure("allowlist", [outside]);
      expect(computer).toMatchObject({ generation, fresh: true });
      const proxyEnv = await docker("inspect", "--format", "{{json .Config.Env}}", names.proxy);
      expect(proxyEnv).toContain(outside);
      expect(proxyEnv).not.toContain(allowed);
      expect(await docker("exec", "--user", "1000:1000", names.container, "cat", "/workspace/checkpoint.txt")).toBe("checkpoint");
      expect(await opensSocket(websocket(view.url))).toBe(false);
      const fresh = await service.session(scope, "view");
      (await frame(websocket(fresh.url))).close();
    } finally {
      socket.close();
      await closed.catch(() => undefined);
    }
  });

  // Needs the sandbox host firewall. The fixture is the only DNS here, so public hosts are checked live, not in this test.
  test.skipIf(process.env.VERIFY_SCREEN_OPEN_EGRESS !== "1")("Web access ON has a routed bridge, and still refuses a private host", async () => {
    generation += 1;
    computer = await ensure("open");
    expect(await engine.inspectNetwork(names.network)).toMatchObject({ internal: false });
    // The replaced computer starts its desktop on first use.
    await operate({ command: "observe" });
    await desktop("ownbot-desktop-ready");
    // The fixture lives on a private Docker address: the open proxy must refuse it like any LAN host.
    // Refused by the proxy: either a network error or its error page, never the fixture (counts prove no HTTP reached it).
    await navigate(`http://${outside}/screen`, outside);
    expect((await counts()).http[`${fixtureAddress}|${outside}`] ?? 0).toBe(0);
    expect(await docker("inspect", names.container, "--format", `{{index .Config.Labels "${LABEL.generation}"}}`)).toBe(String(generation));
  });
});
