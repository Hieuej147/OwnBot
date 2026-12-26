import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ActionPermit, ComputerRef, ProcessEvent, SandboxContext } from "@ownbot/adapter-kit";
import { createBot, putBotWebAccess } from "@ownbot/db";
import { createScratchDatabase, migrateScratchDatabase } from "@ownbot/db/migration-test-db";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createPeopleService } from "../../../apps/server/src/services/people.ts";
import { createMemberWebVisits } from "../../../apps/supervisor/src/member-web-visits.ts";
import { DockerSandboxProvider } from "@ownbot/adapters";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { createSupervisorApp } from "../../../apps/supervisor/src/server.ts";
import { DEFAULT_LIMITS, LABEL, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { dockerTestRuntime } from "./docker-test-runtime.ts";

/**
 * The per-bot egress proxy on real Docker: the supervisor (in
 * this process) creates computers and their proxies from images built beforehand; a fixture
 * container answers DNS, HTTP:80 and TCP:443 and counts what reaches it, so every refusal is
 * proven by a target-side 0 and every allowed request by exactly 1. The fixture sits on a
 * public-looking test network (192.88.99.0/28) and a private one (10.231.77.0/28), both attached
 * to the proxy by the test only. Opt-in:
 * Images: computer from `INCLUDE_TEST_AGENT=1 bash apps/agent-computer/build-image.sh` (test catalog), proxy from
 * `bash apps/egress-proxy/build-image.sh`.
 *   VERIFY_SANDBOX=1 SANDBOX_TEST_IMAGE=sha256:<computer image id> SANDBOX_PROXY_TEST_IMAGE=sha256:<proxy image id> \
 *     pnpm exec vitest run packages/testkit/src/sandbox-egress.docker.test.ts
 * Nothing is pulled or built here (the fixture runs the approved node runtime image, present locally).
 */
const image = process.env.SANDBOX_TEST_IMAGE ?? "";
const proxyImage = process.env.SANDBOX_PROXY_TEST_IMAGE ?? "";
const FIXTURE_IMAGE = "node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7";
const enabled = process.env.VERIFY_SANDBOX === "1" && /^sha256:[0-9a-f]{64}$/.test(image) && /^sha256:[0-9a-f]{64}$/.test(proxyImage);

const verifyMemberWeb = process.env.VERIFY_MEMBER_WEB_ACCESS === "1" && process.env.VERIFY_DATABASE === "1";
const MEMBER_WEB = "11.231.77.10";
const PUBLIC = "192.88.99.10";
const PRIVATE = "10.231.77.10";
const ZONE = "ownbot-t7.test";
const ALLOWED = `allowed.${ZONE}`;
const permit = { auditId: "docker-egress-test" } as unknown as ActionPermit;
const USER = "44444444-4444-4444-8444-444444444444";
const BOT_A = crypto.randomUUID();
const BOT_B = crypto.randomUUID();
const OWNER_A = "c".repeat(64);
const OWNER_B = "d".repeat(64);
const TOKEN = "e".repeat(48);
const FIXTURE_SCRIPT = fileURLToPath(new URL("./fixtures/egress-fixture.mjs", import.meta.url));

function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

interface Counts {
  dns: Record<string, number>;
  http: Record<string, number>;
  tcp: Record<string, number>;
  open: number;
}

describe.skipIf(!enabled)("sandbox egress proxy on Docker", { timeout: 180_000 }, () => {
  const deployment = `e${Date.now().toString(36)}`;
  const nets = { pub: `${deployment}-fixture-pub`, priv: `${deployment}-fixture-priv`, web: `${deployment}-fixture-web` };
  const fixture = `${deployment}-fixture`;
  const runtime = dockerTestRuntime();
  const config = { deployment, image, proxyImage, egressDns: [PUBLIC], masterKey: "n".repeat(48), limits: DEFAULT_LIMITS, runtime, memberRuntime: "runsc" as const };
  let visitsDirectory: string | undefined;
  let visits: ReturnType<typeof createMemberWebVisits> | undefined;
  const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(runtime), async (container) => {
    await visits?.beforeRemove(container).catch(() => {});
  }, runtimeProfile("runsc"));
  let server: ReturnType<typeof serve>;
  let provider: DockerSandboxProvider;
  let fence = 0;

  const counts = async (): Promise<Counts> => (await (await fetch(`http://${PUBLIC}:9000/counts`, { signal: AbortSignal.timeout(5_000) })).json()) as Counts;

  beforeAll(async () => {
    docker("network", "create", "--internal", "--subnet", "192.88.99.0/28", "--label", `${LABEL.deployment}=${deployment}`, nets.pub);
    docker("network", "create", "--internal", "--subnet", "10.231.77.0/28", "--label", `${LABEL.deployment}=${deployment}`, nets.priv);
    docker(
      "run", "-d", "--pull=never", "--name", fixture, "--network", nets.pub, "--ip", PUBLIC,
      "--cap-drop", "ALL", "--cap-add", "NET_BIND_SERVICE", "--read-only",
      "-e", `FIXTURE_PUBLIC=${PUBLIC}`, "-e", `FIXTURE_PRIVATE=${PRIVATE}`,
      ...(verifyMemberWeb ? ["-e", `FIXTURE_MEMBER_WEB=${MEMBER_WEB}`] : []),
      "-v", `${FIXTURE_SCRIPT}:/fixture.mjs:ro`, "--entrypoint", "node", FIXTURE_IMAGE, "/fixture.mjs",
    );
    docker("network", "connect", "--ip", PRIVATE, nets.priv, fixture);
    if (verifyMemberWeb) {
      docker("network", "create", "--internal", "--subnet", "11.231.77.0/28", "--label", `${LABEL.deployment}=${deployment}`, nets.web);
      docker("network", "connect", "--ip", MEMBER_WEB, nets.web, fixture);
      visitsDirectory = await mkdtemp(join(tmpdir(), "ownbot-web-visits-"));
      visits = createMemberWebVisits(undefined, deployment, visitsDirectory);
    }
    // Readiness of a separate process: bounded polling of its own ready line.
    for (let attempt = 0; attempt < 100 && !docker("logs", fixture).includes("fixture-ready"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    await counts();

    const app = createSupervisorApp({ token: TOKEN, computers: createComputerService({ config, engine }), healthy: async () => true });
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    provider = new DockerSandboxProvider({ supervisorUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, supervisorToken: TOKEN });
  }, 120_000);

  afterAll(async () => {
    for (const container of await engine.listContainers({ [LABEL.deployment]: deployment })) await engine.removeContainer(container.name);
    spawnSync("docker", ["rm", "-f", fixture], { stdio: "ignore" });
    for (const bot of [BOT_A, BOT_B]) {
      const names = resourceNames(config, bot);
      for (const network of [names.network, names.outbound]) spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
      spawnSync("docker", ["volume", "rm", names.volume, names.browserProfile], { stdio: "ignore" });
    }
    for (const network of Object.values(nets)) spawnSync("docker", ["network", "rm", network], { stdio: "ignore" });
    server?.close();
    if (visitsDirectory) await rm(visitsDirectory, { recursive: true, force: true });
  }, 120_000);

  const context = (botId: string, generation: number): SandboxContext => {
    fence += 1;
    const issuedAt = Date.now();
    return { userId: USER, botId, signal: AbortSignal.timeout(120_000), authority: { userId: USER, botId, runId: "55555555-5555-4555-8555-555555555555", generation, fence, operationId: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 120_000 } };
  };
  const ensure = async (botId: string, ownerKey: string, generation: number, egress: { revision: number; hosts: string[] }) => {
    const ref = await provider.provision({ botId, ownerKey, generation, fence: fence + 1, egress }, permit, context(botId, generation));
    // The test, not the product, wires the fixture networks to this bot's proxy.
    const proxy = resourceNames(config, botId).proxy;
    for (const network of [nets.pub, nets.priv]) {
      const attached = docker("inspect", "-f", "{{json .NetworkSettings.Networks}}", proxy);
      if (!attached.includes(`"${network}"`)) docker("network", "connect", network, proxy);
    }
    await provider.prepare(ref, permit, context(botId, generation));
    return ref;
  };
  async function sh(ref: ComputerRef, command: string, timeoutMs = 30_000) {
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(ref, { command, timeoutMs }, permit, context(ref.botId, ref.generation))) events.push(event);
    const text = (stream: string) => events.flatMap((event) => (event.type === stream ? [(event as { data: string }).data] : [])).join("");
    return { stdout: text("stdout"), stderr: text("stderr") };
  }
  /** Bash that sends raw requests through $HTTP_PROXY and prints "<label> <status>" per request. */
  const viaProxy = (requests: Array<[label: string, raw: string]>) =>
    [
      `req() { p=\${HTTP_PROXY#http://}; exec 3<>/dev/tcp/\${p%:*}/\${p##*:} 2>/dev/null || { echo "$1 NOPROXY"; return; }; printf "$2" >&3; read -t 15 -r line <&3; echo "$1 $(echo "$line" | awk '{print $2}')"; exec 3>&-; }`,
      ...requests.map(([label, raw]) => `req ${label} '${raw}'`),
    ].join("\n");
  const connectRequest = (target: string) => `CONNECT ${target} HTTP/1.1\\r\\nHost: ${target}\\r\\n\\r\\n`;
  const getRequest = (url: string, host: string) => `GET ${url} HTTP/1.1\\r\\nHost: ${host}\\r\\nConnection: close\\r\\n\\r\\n`;
  const statuses = (stdout: string) => Object.fromEntries(stdout.trim().split("\n").map((line) => line.split(" ") as [string, string]));

  let a: ComputerRef;
  const policyA = { revision: 2, hosts: [ALLOWED, `mixed.${ZONE}`, `private.${ZONE}`, `meta.${ZONE}`, `loop.${ZONE}`, `rebind.${ZONE}`] };

  test("the computer gets the proxy in its environment without credentials, and NO_PROXY empty", async () => {
    a = await ensure(BOT_A, OWNER_A, 1, policyA);
    const { stdout } = await sh(a, "env | grep -i _proxy | sort");
    expect(stdout).toBe("HTTPS_PROXY=http://egress-proxy:4750\nHTTP_PROXY=http://egress-proxy:4750\nNO_PROXY=\nhttp_proxy=http://egress-proxy:4750\nhttps_proxy=http://egress-proxy:4750\nno_proxy=\n");
  });

  test("an allowed exact host gets exactly one request; a blocked host gets none (not even a DNS query)", async () => {
    const before = await counts();
    const { stdout } = await sh(a, viaProxy([
      ["allowed", getRequest(`http://${ALLOWED}/`, ALLOWED)],
      ["blocked", getRequest(`http://other.${ZONE}/`, `other.${ZONE}`)],
      ["connect", connectRequest(`${ALLOWED}:443`)],
    ]));
    expect(statuses(stdout)).toEqual({ allowed: "200", blocked: "407", connect: "200" });
    const after = await counts();
    expect((after.http[`${PUBLIC}|${ALLOWED}`] ?? 0) - (before.http[`${PUBLIC}|${ALLOWED}`] ?? 0)).toBe(1);
    expect(after.http[`${PUBLIC}|other.${ZONE}`] ?? 0).toBe(0);
    expect(after.dns[`other.${ZONE}`] ?? 0).toBe(0);
    expect((after.tcp[PUBLIC] ?? 0) - (before.tcp[PUBLIC] ?? 0)).toBe(1);
  });

  test("Web access off blocks package registries outside the configured allowlist", async () => {
    const { stdout } = await sh(a, viaProxy([
      ["pypi", connectRequest("pypi.org:443")],
      ["python-files", connectRequest("files.pythonhosted.org:443")],
      ["npm", connectRequest("registry.npmjs.org:443")],
    ]));
    expect(statuses(stdout)).toEqual({ pypi: "407", "python-files": "407", npm: "407" });
  });

  test("direct IPs, private/metadata/loopback names, mixed answers, mapped/NAT64 literals and wrong ports are refused with 0 requests", async () => {
    const before = await counts();
    const { stdout } = await sh(a, viaProxy([
      ["ip-connect", connectRequest(`${PUBLIC}:443`)],
      ["ip-get", getRequest(`http://${PUBLIC}/`, PUBLIC)],
      ["private", connectRequest(`private.${ZONE}:443`)],
      ["private-ip", connectRequest(`${PRIVATE}:443`)],
      ["meta", connectRequest(`meta.${ZONE}:443`)],
      ["loop", connectRequest(`loop.${ZONE}:443`)],
      ["mixed", connectRequest(`mixed.${ZONE}:443`)],
      ["mapped", connectRequest(`[::ffff:${PUBLIC}]:443`)],
      ["nat64", connectRequest("[64:ff9b::c058:630a]:443")],
      ["connect-80", connectRequest(`${ALLOWED}:80`)],
      ["connect-22", connectRequest(`${ALLOWED}:22`)],
      ["http-8080", getRequest(`http://${ALLOWED}:8080/`, `${ALLOWED}:8080`)],
      ["https-get", getRequest(`https://${ALLOWED}/`, ALLOWED)],
    ]));
    for (const [label, status] of Object.entries(statuses(stdout))) expect(Number(status), label).toBeGreaterThanOrEqual(400);
    const after = await counts();
    expect(after.tcp).toEqual(before.tcp);
    expect(after.http).toEqual(before.http);
    expect(after.tcp[PRIVATE] ?? 0).toBe(0);
  });

  test("DNS rebinding: a name alternating public/private is dialled only at the address checked", async () => {
    const before = await counts();
    const { stdout } = await sh(a, viaProxy([1, 2, 3, 4].map((n) => [`r${n}`, connectRequest(`rebind.${ZONE}:443`)])));
    expect(Object.values(statuses(stdout)).sort()).toEqual(["200", "200", "502", "502"]);
    const after = await counts();
    expect((after.tcp[PUBLIC] ?? 0) - (before.tcp[PUBLIC] ?? 0)).toBe(2);
    expect(after.tcp[PRIVATE] ?? 0).toBe(0);
  });

  test("no bypass: without the proxy (NO_PROXY, unset env, raw socket, DNS) nothing leaves the computer", async () => {
    const before = await counts();
    const { stdout } = await sh(a, [
      `timeout 3 bash -c 'echo > /dev/tcp/${PUBLIC}/80' 2>/dev/null && echo RAW-OPEN || echo RAW-CLOSED`,
      `NO_PROXY='*' no_proxy='*' timeout 3 bash -c 'exec 3<>/dev/tcp/${ALLOWED}/80' 2>/dev/null && echo NAME-OPEN || echo NAME-CLOSED`,
      `timeout 5 getent hosts ${ALLOWED} > /dev/null && echo DNS-RESOLVED || echo DNS-NONE`,
      `timeout 3 bash -c 'echo > /dev/udp/${PUBLIC}/53' 2>/dev/null; echo UDP-SENT`,
    ].join("\n"));
    expect(stdout).toContain("RAW-CLOSED");
    expect(stdout).toContain("NAME-CLOSED");
    expect(stdout).toContain("DNS-NONE");
    const after = await counts();
    expect(after.tcp).toEqual(before.tcp);
    expect(after.http).toEqual(before.http);
    expect(after.dns[ALLOWED] ?? 0).toBe(before.dns[ALLOWED] ?? 0);
  });

  test("Docker's embedded DNS does not forward external names for a container only on the internal network (no DNS tunnel)", async () => {
    const name = `tunnel-${Date.now().toString(36)}.${ZONE}`;
    const probe = spawnSync("docker", ["run", "--rm", "--pull=never", "--network", resourceNames(config, BOT_A).network, "--dns", PUBLIC, "--entrypoint", "getent", image, "hosts", name], { encoding: "utf8", timeout: 30_000 });
    expect(probe.status).not.toBe(0);
    const { stdout } = await sh(a, `timeout 5 getent hosts ${name} || echo NONE`);
    expect(stdout).toContain("NONE");
    expect((await counts()).dns[name] ?? 0).toBe(0);
  });

  test("another bot cannot reach this bot's proxy or computer, and its own alias is its own proxy", async () => {
    const b = await ensure(BOT_B, OWNER_B, 1, { revision: 1, hosts: [] });
    const namesA = resourceNames(config, BOT_A);
    const proxyA = docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${namesA.network}").IPAddress}}`, namesA.proxy);
    const computerA = (await engine.inspectContainer(a.providerRef))!.ip!;
    const { stdout } = await sh(b, [
      `timeout 3 bash -c 'echo > /dev/tcp/${proxyA}/4750' 2>/dev/null && echo PROXY-A-OPEN || echo PROXY-A-CLOSED`,
      `timeout 3 bash -c 'echo > /dev/tcp/${computerA}/4100' 2>/dev/null && echo COMPUTER-A-OPEN || echo COMPUTER-A-CLOSED`,
      "getent hosts egress-proxy | awk '{print $1}'",
    ].join("\n"));
    expect(stdout).toContain("PROXY-A-CLOSED");
    expect(stdout).toContain("COMPUTER-A-CLOSED");
    expect(stdout).not.toContain(`${proxyA}\n`);
    // Bot B allows nothing: the same allowed host is refused for it, and nothing arrives.
    const before = await counts();
    expect(statuses((await sh(b, viaProxy([["b", getRequest(`http://${ALLOWED}/`, ALLOWED)]]))).stdout)).toEqual({ b: "407" });
    expect((await counts()).http).toEqual(before.http);
  });

  test("a new revision replaces the proxy: an open tunnel dies and the revoked host is refused", async () => {
    const namesA = resourceNames(config, BOT_A);
    const proxyIp = docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${namesA.network}").IPAddress}}`, namesA.proxy);
    const socket = connect({ host: proxyIp, port: 4750 });
    const established = new Promise<string>((resolve, reject) => {
      socket.once("data", (chunk) => resolve(chunk.toString("utf8").split("\r\n")[0] ?? ""));
      socket.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(`CONNECT ${ALLOWED}:443 HTTP/1.1\r\nHost: ${ALLOWED}:443\r\n\r\n`);
    expect(await established).toMatch(/ 200 /);
    expect((await counts()).open).toBeGreaterThanOrEqual(1);

    a = await ensure(BOT_A, OWNER_A, 1, { revision: 3, hosts: [] });
    await closed;
    const { stdout } = await sh(a, viaProxy([["revoked", connectRequest(`${ALLOWED}:443`)]]));
    expect(statuses(stdout)).toEqual({ revoked: "407" });
  });

  test.skipIf(!verifyMemberWeb)("member Web access opens after a grant and revocation removes the running generation", async () => {
    const scratch = await createScratchDatabase();
    const { db } = scratch.handle;
    const { seedActor, signInAs } = await import("./harness.ts");
    let memberBot: string | undefined;
    try {
      await migrateScratchDatabase(scratch);
      const owner = await seedActor(db);
      await signInAs(db, owner, "owner");
      const member = await seedActor(db);
      const bot = await createBot(db, { userId: member, name: "Member Web fixture" });
      memberBot = bot.id;
      const scope = { userId: member, botId: bot.id, threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
        ttlMs: 90_000, signal: AbortSignal.timeout(120_000) };
      const lifecycle = createSandboxLifecycle({ db, provider, deployment, egressCeiling: new Set() });
      const people = createPeopleService({ db, sandbox: lifecycle });
      const names = resourceNames(config, bot.id);
      const webHost = `web.${ZONE}`;
      const probe = async (computer: ComputerRef, sandbox: SandboxContext, destinations: Array<[string, string]>) => {
        const proxy = await engine.inspectContainer(names.proxy);
        for (const network of Object.values(nets)) {
          if (!proxy?.networks[network]) docker("network", "connect", network, names.proxy);
        }
        let output = "";
        const command = viaProxy(destinations.map(([label, host]) => [label, getRequest(`http://${host}/fixture?sample=1`, host)]));
        for await (const event of provider.execute(computer, { command, timeoutMs: 30_000 }, permit, sandbox)) {
          if (event.type === "stdout") output += event.data;
        }
        return statuses(output);
      };
      const checkClosed = () => lifecycle.run(scope, permit, ({ computer, context }) => probe(computer, context, [["web", webHost]]));
      expect(await checkClosed()).toEqual({ web: "407" });
      await people.setMemberWebAccess(owner, true, member);
      const saved = await putBotWebAccess(db, { userId: member, botId: bot.id, webAccess: true });
      expect(saved.status).toBe("saved");
      if (saved.status !== "saved" || saved.generation === undefined) throw new Error("Expected a running generation");
      expect(await lifecycle.removeNow({ userId: member, botId: bot.id, revokeGeneration: saved.generation })).toBe("removed");

      const reached = Promise.withResolvers<Record<string, string>>();
      const release = Promise.withResolvers<void>();
      const active = lifecycle.run(scope, permit, async ({ computer, context }) => {
        reached.resolve(await probe(computer, context, [["web", webHost], ["lan", `private.${ZONE}`], ["metadata", `meta.${ZONE}`]]));
        await release.promise;
      });
      void active.catch(reached.reject);
      try {
        const result = await reached.promise;
        expect(result.web).toBe("200");
        expect(Number(result.lan)).toBeGreaterThanOrEqual(400);
        expect(Number(result.metadata)).toBeGreaterThanOrEqual(400);
        expect((await engine.inspectNetwork(names.network))?.internal).toBe(true);
        await people.setMemberWebAccess(owner, false, member);
        expect(await engine.inspectContainer(names.container)).toBeNull();
        expect(await engine.inspectContainer(names.proxy)).toBeNull();
        expect(await visits!.list(member)).toEqual([expect.objectContaining({ host: webHost, at: expect.any(String) })]);
        expect(await visits!.list(owner)).toEqual([]);
      } finally {
        release.resolve();
        await active;
      }
      expect(await checkClosed()).toEqual({ web: "407" });
    } finally {
      if (memberBot) {
        const names = resourceNames(config, memberBot);
        for (const name of [names.container, names.proxy]) await engine.removeContainer(name);
        for (const name of [names.network, names.outbound]) await engine.removeNetwork(name);
        for (const name of [names.volume, names.browserProfile]) await engine.removeVolume(name);
      }
      await scratch.drop();
    }
  });

  test("a missing proxy means offline: prepare refuses the computer until ensure starts the proxy again", async () => {
    docker("rm", "-f", resourceNames(config, BOT_A).proxy);
    await expect(provider.prepare(a, permit, context(BOT_A, 1))).rejects.toMatchObject({ name: "SandboxUnavailableError" });
    a = await ensure(BOT_A, OWNER_A, 1, { revision: 3, hosts: [] });
    expect((await sh(a, "echo ok")).stdout).toBe("ok\n");
  });

  test("stop removes the computer, the proxy and both networks; the workspace stays", async () => {
    const names = resourceNames(config, BOT_A);
    await provider.stop({ botId: BOT_A, providerRef: a.providerRef, generation: 1 }, { ownerKey: OWNER_A, fence: fence + 1 }, AbortSignal.timeout(30_000));
    expect(await engine.inspectContainer(names.container)).toBeNull();
    expect(await engine.inspectContainer(names.proxy)).toBeNull();
    expect(await engine.inspectNetwork(names.network)).toBeNull();
    expect(await engine.inspectNetwork(names.outbound)).toBeNull();
    expect(spawnSync("docker", ["volume", "inspect", names.volume]).status).toBe(0);
  });
});
