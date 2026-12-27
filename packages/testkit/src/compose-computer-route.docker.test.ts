import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { type AddressInfo, connect, createServer as createUnixServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createComputerTunnel } from "../../../apps/supervisor/src/computer-tunnel.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { COMPUTER_PORT, LABEL, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { dockerTestRuntime } from "./docker-test-runtime.ts";

/**
 * The Compose network layout on real Docker. The worker runs in a container on its own bridge with
 * the supervisor's private socket mounted, like infra/compose/docker-compose.computers.yml; the
 * computer sits on an internal bridge. Docker does not route between the two bridges, so the worker
 * reaches the computer only through the supervisor's CONNECT route. The supervisor side runs in this
 * process. Opt-in, using only the approved node runtime image already present locally:
 *   VERIFY_COMPOSE_ROUTE=1 [SANDBOX_TEST_RUNTIME=runc|runsc] pnpm exec vitest run packages/testkit/src/compose-computer-route.docker.test.ts
 */
const NODE_IMAGE = "node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7";
const enabled = process.env.VERIFY_COMPOSE_ROUTE === "1";
const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const BOT = "11111111-1111-4111-8111-111111111111";
const TOKEN = randomBytes(24).toString("hex");
const id = randomBytes(4).toString("hex");
const deployment = `route${id}`;
const names = { app: `ownbot-route-app-${id}`, computers: `ownbot-route-c-${id}`, computer: `ownbot-${deployment}-c-${id}` };

function docker(args: string[], timeout = 60_000): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/** What the worker does before a CLI run: ensure the computer, then check its health. */
const WORKER = `
const { DockerSandboxProvider } = await import("/app/packages/adapters/src/docker-sandbox.ts");
const provider = new DockerSandboxProvider({
  supervisorUrl: "http://127.0.0.1:4300", supervisorToken: process.env.TOKEN, computerTunnel: process.env.ROUTE === "tunnel",
});
const now = Date.now();
const authority = { userId: "22222222-2222-4222-8222-222222222222", botId: "${BOT}", runId: "33333333-3333-4333-8333-333333333333",
  generation: 1, fence: 1, operationId: crypto.randomUUID(), issuedAt: now, expiresAt: now + 60000 };
const context = { userId: authority.userId, botId: authority.botId, signal: AbortSignal.timeout(20000), authority };
try {
  const ref = await provider.provision({ botId: authority.botId, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: { revision: 1, hosts: [] } }, {}, context);
  await provider.prepare(ref, {}, context);
  console.log("RESULT ready");
} catch (error) {
  console.log("RESULT " + error.name);
}
process.exit(0);
`;

describe.skipIf(!enabled)("Compose: the worker reaches a computer only through the supervisor", () => {
  let socketDir = "";
  let supervisor: Server;
  let relay: ReturnType<typeof createUnixServer>;

  beforeAll(async () => {
    expect(docker(["image", "inspect", NODE_IMAGE]).status, "the node runtime image must be present locally").toBe(0);
    expect(docker(["network", "create", names.app]).status).toBe(0);
    expect(docker(["network", "create", "--internal", names.computers]).status).toBe(0);
    const health = JSON.stringify({ ready: true, guard: true, offline: true, proxy: true, workspace: true });
    const started = docker(["run", "-d", "--name", names.computer, "--network", names.computers, "--runtime", dockerTestRuntime(),
      "--label", `${LABEL.managed}=true`, "--label", `${LABEL.deployment}=${deployment}`, "--label", `${LABEL.kind}=computer`, NODE_IMAGE,
      "node", "-e", `require("http").createServer((q,s)=>{s.setHeader("content-type","application/json");s.end(${JSON.stringify(health)})}).listen(${COMPUTER_PORT})`]);
    expect(started.status, started.stderr).toBe(0);
    const ip = docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", names.computer]).stdout;
    expect(ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    // The supervisor: its HTTP API answers the ensure, and its CONNECT route is the code under test.
    const ensured = { providerRef: names.computer, generation: 1, endpoint: { host: ip, port: COMPUTER_PORT }, token: "c".repeat(64), specHash: "a".repeat(64), fresh: true };
    supervisor = createServer((request, response) => {
      request.resume();
      response.writeHead(request.url === `/computers/${BOT}/ensure` ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(request.url === `/computers/${BOT}/ensure` ? ensured : {}));
    });
    const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(dockerTestRuntime()));
    supervisor.on("connect", createComputerTunnel({ deployment, token: TOKEN, engine }).handle);
    await new Promise<void>((done) => supervisor.listen(0, "127.0.0.1", done));
    const port = (supervisor.address() as AddressInfo).port;

    // The host side of infra/compose/supervisor-tunnel.mjs: the private socket carries bytes to the supervisor.
    socketDir = await mkdtemp(join(tmpdir(), "ownbot-route-"));
    relay = createUnixServer((client) => {
      const upstream = connect(port, "127.0.0.1");
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((done) => relay.listen(join(socketDir, "control.sock"), done));
  }, 120_000);

  afterAll(async () => {
    docker(["rm", "-f", names.computer]);
    for (const network of [names.app, names.computers]) docker(["network", "rm", network]);
    supervisor?.close();
    relay?.close();
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
  });

  /**
   * Runs the worker step in a container on the app bridge, as the Compose worker service. Asynchronous:
   * the supervisor it talks to runs on this process's event loop.
   */
  function worker(route: "direct" | "tunnel"): Promise<string> {
    const name = `ownbot-route-w-${id}-${route}`;
    const child = spawn("docker", ["run", "--rm", "--name", name, "--network", names.app, "-v", `${REPO}:/app:ro`, "-v", `${socketDir}:/run/ownbot-supervisor`,
      "-e", "OWNBOT_SUPERVISOR_TUNNEL=client", "-e", `TOKEN=${TOKEN}`, "-e", `ROUTE=${route}`, "-e", "NODE_OPTIONS=--experimental-transform-types",
      NODE_IMAGE, "node", "--import", "/app/infra/compose/supervisor-tunnel.mjs", "--input-type=module", "-e", WORKER]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => docker(["rm", "-f", name]), 90_000);
    return new Promise((done) => child.once("close", (status) => {
      clearTimeout(timer);
      done(/RESULT (\S+)/.exec(output)?.[1] ?? `exit ${status}: ${output.slice(-400)}`);
    }));
  }

  test("dialing the computer address from the worker bridge fails, as on the v0.2.5 VPS", async () => {
    expect(await worker("direct")).toBe("SandboxUnavailableError");
  }, 120_000);

  test("through the supervisor route the worker reaches the computer", async () => {
    expect(await worker("tunnel")).toBe("ready");
  }, 120_000);
});
