import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ActionPermit, ComputerRef, ProcessEvent, ProvisionRequest, SandboxContext } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import { defaultPolicy } from "@ownbot/contracts";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { createSupervisorApp } from "../../../apps/supervisor/src/server.ts";
import { DEFAULT_LIMITS, LABEL, computerToken, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { cliPermissions } from "@ownbot/runner/executor/cli-permissions.ts";
import { createActionGateway } from "@ownbot/runner/gateway/gateway.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { dockerTestRuntime } from "./docker-test-runtime.ts";

/**
 * The sandbox on real Docker: the supervisor (in this process, on
 * loopback) creates computers from the image built beforehand by apps/agent-computer/build-image.sh;
 * the Docker provider talks to them as the worker does. Opt-in:
 * Images: computer from `INCLUDE_TEST_AGENT=1 bash apps/agent-computer/build-image.sh` (test catalog), proxy from
 * `bash apps/egress-proxy/build-image.sh`.
 *   SANDBOX_TEST_RUNTIME=runc VERIFY_SANDBOX=1 SANDBOX_TEST_IMAGE=sha256:<computer image id> SANDBOX_PROXY_TEST_IMAGE=sha256:<proxy image id> \
 *     pnpm exec vitest run packages/testkit/src/sandbox.docker.test.ts
 * Repeat with SANDBOX_TEST_RUNTIME=runsc to check gVisor.
 * Nothing is pulled or built here. Every resource carries this run's own deployment label and is
 * removed at the end.
 */
const image = process.env.SANDBOX_TEST_IMAGE ?? "";
const proxyImage = process.env.SANDBOX_PROXY_TEST_IMAGE ?? "";
/** With an empty allowlist, the bot's proxy refuses every destination. */
const NO_EGRESS = { revision: 1, hosts: [] };
const enabled = process.env.VERIFY_SANDBOX === "1" && /^sha256:[0-9a-f]{64}$/.test(image) && /^sha256:[0-9a-f]{64}$/.test(proxyImage);

const permit = { auditId: "docker-test" } as unknown as ActionPermit;
const USER = "22222222-2222-4222-8222-222222222222";
const BOT_A = crypto.randomUUID();
const BOT_B = crypto.randomUUID();
const TEAM_BOT = crypto.randomUUID();
const TEAM_KEY = "e".repeat(64);
const OWNER_A = "a".repeat(64);
const OWNER_B = "b".repeat(64);
const TOKEN = "s".repeat(48);

describe.skipIf(!enabled)("sandbox on Docker", { timeout: 120_000 }, () => {
  const deployment = `t${Date.now().toString(36)}`;
  const runtime = dockerTestRuntime();
  const config = { deployment, image, proxyImage, egressDns: [], masterKey: "m".repeat(48), limits: DEFAULT_LIMITS, runtime };
  const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(runtime));
  let server: ReturnType<typeof serve>;
  let provider: DockerSandboxProvider;
  let fence = 0;

  beforeAll(async () => {
    const app = createSupervisorApp({ token: TOKEN, computers: createComputerService({ config, engine }), healthy: async () => true });
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    provider = new DockerSandboxProvider({ supervisorUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, supervisorToken: TOKEN });
  }, 60_000);

  afterAll(async () => {
    for (const container of await engine.listContainers({ [LABEL.deployment]: deployment })) await engine.removeContainer(container.name);
    const resources = [resourceNames(config, BOT_A), resourceNames(config, BOT_B), resourceNames(config, TEAM_BOT), resourceNames(config, TEAM_BOT, OWNER_B)];
    for (const names of resources) {
      await engine.removeNetwork(names.network);
      await engine.removeNetwork(names.outbound);
      spawnSync("docker", ["volume", "rm", names.volume, names.browserProfile], { stdio: "ignore" });
    }
    spawnSync("docker", ["volume", "rm", `ownbot-${deployment}-team-${TEAM_KEY}`], { stdio: "ignore" });
    server?.close();
  }, 120_000);

  const context = (botId: string, generation: number): SandboxContext => {
    fence += 1;
    const issuedAt = Date.now();
    return { userId: USER, botId, signal: AbortSignal.timeout(120_000), authority: { userId: USER, botId, runId: "33333333-3333-4333-8333-333333333333", generation, fence, operationId: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 120_000 } };
  };
  const ensure = async (botId: string, ownerKey: string, generation: number, mounts?: Pick<ProvisionRequest, "sharedWorkspace" | "teamKey" | "teamShared">) => {
    const ref = await provider.provision({ botId, ownerKey, generation, fence: fence + 1, egress: NO_EGRESS, ...mounts }, permit, context(botId, generation));
    await provider.prepare(ref, permit, context(botId, generation));
    return ref;
  };
  async function sh(ref: ComputerRef, command: string, timeoutMs = 20_000) {
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(ref, { command, timeoutMs }, permit, context(ref.botId, ref.generation))) events.push(event);
    const text = (stream: string) => events.flatMap((event) => (event.type === stream ? [(event as { data: string }).data] : [])).join("");
    return { stdout: text("stdout"), stderr: text("stderr"), exit: events.at(-1) as Extract<ProcessEvent, { type: "exit" }> };
  }

  let a: ComputerRef;
  test("ensure starts a ready computer: UID 1000, offline, guard on, read-only rootfs, no Docker socket", async () => {
    a = await ensure(BOT_A, OWNER_A, 1);
    expect(a).toMatchObject({ generation: 1, fresh: true });
    const { stdout, exit } = await sh(a, "id -u; id -g; test -e /var/run/docker.sock && echo SOCKET; touch /opt/x 2>&1 || echo ROFS; touch /x 2>&1 || echo ROOTFS; echo ok > /workspace/w && echo WS; cat /proc/self/status | grep -E '^(CapEff|NoNewPrivs)'");
    expect(exit).toMatchObject({ code: 0 });
    expect(stdout).toContain("1000\n1000\n");
    expect(stdout).not.toContain("SOCKET");
    expect(stdout).toContain("ROFS");
    expect(stdout).toContain("ROOTFS");
    expect(stdout).toContain("WS");
    expect(stdout).toMatch(/CapEff:\s+0000000000000000/);
    expect(stdout).toMatch(/NoNewPrivs:\s+1/);
  });

  test("shell commands are isolated: Landlock on runc, namespaces on gVisor, which has no Landlock", () => {
    const logs = spawnSync("docker", ["logs", a.providerRef], { encoding: "utf8" });
    const mode = /"event":"computer\.ready".*"shellIsolation":"(\w+)"/.exec(logs.stdout + logs.stderr)?.[1];
    expect(mode).toBe(runtime === "runsc" ? "namespace" : "landlock");
  });

  test.runIf(runtime === "runsc")("a gVisor command has a private devpts instance", async () => {
    // A pseudo-terminal held outside the command, as the owner's Terminal holds one.
    const holder = spawnSync("docker", ["exec", "-d", "--user", "1000:1000", a.providerRef,
      "script", "-qc", "sleep 30", "/dev/null"], { encoding: "utf8" });
    expect(holder.status).toBe(0);
    await expect.poll(() => spawnSync("docker", ["exec", a.providerRef, "ls", "/dev/pts"], { encoding: "utf8" }).stdout,
      { timeout: 5_000 }).toMatch(/^\d+$/m);
    const { stdout, stderr, exit } = await sh(a, "ls -1 /dev/pts");
    expect(exit, stderr).toMatchObject({ code: 0 });
    expect(stdout.trim()).toBe("ptmx");
  });

  test("the bot shell can start a tmux session, send input, and capture pane output", async () => {
    const { stdout, stderr, exit } = await sh(a, [
      "set -e",
      "test_dir=$(mktemp -d /tmp/ownbot-tmux.XXXXXX)",
      'export TMUX_TEST_SOCKET="$test_dir/socket"',
      'tmux() { command tmux -f /dev/null -S "$TMUX_TEST_SOCKET" "$@"; }',
      "trap 'tmux kill-server 2>/dev/null || true; rm -f -- \"$TMUX_TEST_SOCKET\"; rmdir -- \"$test_dir\"' EXIT",
      "tmux new-session -d -s bot 'stty -echo; while IFS= read -r line; do printf \"received: %s\\n\" \"$line\"; done'",
      // Signal after the marker has passed through the pane so capture-pane can see the output.
      "tmux pipe-pane -t bot 'grep -m 1 -F \"received: ownbot-tmux\" >/dev/null && tmux -S \"$TMUX_TEST_SOCKET\" wait-for -S output'",
      "tmux send-keys -t bot -l ownbot-tmux",
      "tmux send-keys -t bot Enter",
      "tmux wait-for output",
      "tmux capture-pane -p -t bot",
    ].join("\n"));
    expect(exit, stderr).toMatchObject({ code: 0, timedOut: false });
    expect(stdout.trim()).toBe("received: ownbot-tmux");
  });

  test("the command cannot read the API's token: env, /proc environ, mem and fd are closed", async () => {
    const token = computerToken(config, OWNER_A, BOT_A, 1);
    const { stdout, stderr } = await sh(a, [
      "env",
      "api=$(grep -l agent-computer/src/main.ts /proc/[0-9]*/cmdline 2>/dev/null | head -1 | cut -d/ -f3); echo API=$api",
      "cat /proc/$api/environ 2>&1 | head -c 200; echo",
      "head -c 16 /proc/$api/mem 2>&1; echo",
      "ls /proc/$api/fd 2>&1 | head -3",
      "cat /proc/1/environ 2>&1 | head -c 200; echo",
      "tr '\\0' '\\n' < /proc/$$/environ",
    ].join("; "));
    expect(stdout + stderr).not.toContain(token);
    expect(stdout).toMatch(/API=\d+/);
    expect(stdout).toMatch(/Permission denied/);
    expect(stdout).not.toMatch(/^COMPUTER_TOKEN=/m);
    // Nor is it in the container's configuration: it came on stdin.
    expect(spawnSync("docker", ["inspect", a.providerRef], { encoding: "utf8" }).stdout).not.toContain(token);
  });

  test("no network: a public address and the host gateway are unreachable", async () => {
    const { stdout } = await sh(a, "for target in 1.1.1.1/443 8.8.8.8/53 $(ip route 2>/dev/null | awk '/default/{print $3}')/22; do timeout 3 bash -c \"echo > /dev/tcp/${target}\" 2>/dev/null && echo OPEN $target || echo CLOSED $target; done");
    expect(stdout).not.toContain("OPEN");
    expect(stdout).toContain("CLOSED 1.1.1.1/443");
  });

  test("file API refuses a symlink the shell made, even one pointing inside", async () => {
    await sh(a, "mkdir -p /workspace/src && printf 'Xin chào' > /workspace/src/a.txt && ln -sf /etc/passwd /workspace/pw && ln -sf /workspace/src /workspace/srclink && mkfifo /workspace/fifo");
    expect(await provider.readFile(a, "src/a.txt", { maxBytes: 100 }, permit, context(BOT_A, 1))).toEqual({ content: "Xin chào", truncated: false });
    for (const path of ["pw", "srclink/a.txt", "fifo"]) {
      await expect(provider.readFile(a, path, { maxBytes: 100 }, permit, context(BOT_A, 1)), path).rejects.toMatchObject({ name: "SandboxRequestError" });
    }
    await expect(provider.writeFile(a, { path: "pw", content: "x", append: false }, permit, context(BOT_A, 1))).rejects.toMatchObject({ code: "path_refused" });
    const { stdout } = await sh(a, "head -1 /etc/passwd");
    expect(stdout).toMatch(/^root:/);
  });

  test("native tool permission denies shell-created symlinks before the CLI opens them", async () => {
    const seeded = await sh(a, [
      "printf 'workspace fixture' > /workspace/native-note",
      "ln -s /etc/passwd /workspace/native-link",
      "ln -s /etc /workspace/native-parent",
      "ln -s /proc/self/fd /workspace/native-proc",
      "ln -s /missing-native-destination /workspace/native-dangling",
    ].join(" && "));
    expect(seeded.exit.code).toBe(0);

    const cliContext = context(BOT_A, a.generation);
    const scope = { userId: USER, botId: BOT_A, threadId: crypto.randomUUID(), runId: cliContext.authority.runId, initiator: "person" as const };
    const policy = defaultPolicy({ personalRules: [{
      id: "allow-write", label: "Allow native writes", effect: "allow", botId: null, match: { tools: ["write_file"] },
    }] });
    const gateway = createActionGateway({ policies: { load: async () => policy },
      audit: { append: async () => ({ id: "native-path-test" }) }, mode: "always_allow" });
    const lifecycle = {
      verifyNativePath: (_scope, path, allowMissing, signal) =>
        provider.verifyNativePath(a, path, allowMissing, { ...context(BOT_A, a.generation), signal }),
    } satisfies Pick<SandboxLifecycle, "verifyNativePath">;
    const access = cliPermissions({ db: undefined!, lease: undefined, provider: "claude", gateway, scope,
      signal: cliContext.signal, push: async () => {}, sandbox: { lifecycle: lifecycle as SandboxLifecycle, provider: "claude" } });
    const permission = (tool: string, file_path: string) =>
      access.permission({ requestId: crypto.randomUUID(), tool, input: { file_path } });

    expect(await permission("Read", "/workspace/native-note")).toMatchObject({ allowed: true });
    expect(await provider.readFile(a, "native-note", { maxBytes: 100 }, permit, context(BOT_A, a.generation)))
      .toMatchObject({ content: "workspace fixture" });
    expect(await permission("Write", "new-dir/new-file")).toMatchObject({ allowed: true });
    for (const [tool, path] of [
      ["Read", "/workspace/native-link"], ["Read", "native-parent/passwd"], ["Read", "native-proc/0"],
      ["Edit", "native-link"], ["Write", "native-parent/new-file"], ["Write", "native-dangling"],
    ] as const) {
      expect(await permission(tool, path), `${tool} ${path}`).toMatchObject({ allowed: false });
    }
  });

  test("Team actors can update the same shared file while their private volumes and file roots stay separate", async () => {
    const team = { teamKey: TEAM_KEY, teamShared: true as const };
    const owner = await ensure(TEAM_BOT, OWNER_A, 1, team);
    const member = await ensure(TEAM_BOT, OWNER_B, 1, { ...team, sharedWorkspace: true });
    const seeded = await sh(owner, "stat -c '%u:%g %a' /team/shared && echo owner > /team/shared/team.txt && echo private > /workspace/owner.txt");
    expect(seeded.exit.code).toBe(0);
    // gVisor's namespace jail maps only the computer user: root shows as the overflow id.
    expect(seeded.stdout.trim()).toBe(runtime === "runsc" ? "65534:65534 1777" : "0:0 1777");

    const appended = await sh(member, "test ! -e /workspace/owner.txt && echo member >> /team/shared/team.txt && echo own > /workspace/member.txt && ln -s /team/shared/team.txt /workspace/shared-link");
    expect(appended.exit.code).toBe(0);
    expect(await sh(owner, "test ! -e /workspace/member.txt && cat /team/shared/team.txt")).toMatchObject({ stdout: "owner\nmember\n", exit: { code: 0 } });
    expect(await provider.readFile(member, "member.txt", { maxBytes: 100 }, permit, context(TEAM_BOT, 1))).toMatchObject({ content: "own\n" });
    for (const path of ["/team/shared/team.txt", "../team/shared/team.txt", "shared-link"]) {
      await expect(provider.readFile(member, path, { maxBytes: 100 }, permit, context(TEAM_BOT, 1))).rejects.toMatchObject({ name: "SandboxRequestError" });
    }

    await provider.stop(member, { ownerKey: OWNER_B, fence: fence + 1, revoke: true }, AbortSignal.timeout(30_000));
    const next = await ensure(TEAM_BOT, OWNER_B, 2, { sharedWorkspace: true });
    expect(await sh(next, "test ! -e /team/shared/team.txt && test ! -w /team/shared && cat /workspace/member.txt")).toMatchObject({ stdout: "own\n", exit: { code: 0 } });
    expect(await sh(owner, "cat /team/shared/team.txt")).toMatchObject({ stdout: "owner\nmember\n", exit: { code: 0 } });
  });

  test("raw file API round-trips binary bytes, never overwrites, and refuses symlinks and oversized files", async () => {
    await sh(a, "head -c 70000 /dev/urandom > /workspace/blob.bin && ln -sf /etc/passwd /workspace/rawpw");
    const { stdout: digest } = await sh(a, "sha256sum /workspace/blob.bin | cut -d' ' -f1");
    const read = await provider.readFileBytes(a, "blob.bin", { maxBytes: 100_000 }, permit, context(BOT_A, 1));
    const bytes = Buffer.from(await new Response(read.stream).arrayBuffer());
    expect(read.sizeBytes).toBe(70_000);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest.trim());

    const copy = async (path: string) => provider.writeFileBytes(a, { path, sizeBytes: bytes.length, bytes: (async function* () { yield bytes; })() }, permit, context(BOT_A, 1));
    expect(await copy("attachments/abcdef01/copy.bin")).toEqual({ bytes: 70_000 });
    expect((await sh(a, "sha256sum /workspace/attachments/abcdef01/copy.bin | cut -d' ' -f1")).stdout.trim()).toBe(digest.trim());
    await expect(copy("attachments/abcdef01/copy.bin")).rejects.toMatchObject({ name: "SandboxRequestError" });
    await expect(provider.readFileBytes(a, "rawpw", { maxBytes: 100_000 }, permit, context(BOT_A, 1))).rejects.toMatchObject({ name: "SandboxRequestError" });
    await expect(provider.readFileBytes(a, "../etc/passwd", { maxBytes: 100_000 }, permit, context(BOT_A, 1))).rejects.toMatchObject({ name: "SandboxRequestError" });
    await expect(provider.readFileBytes(a, "blob.bin", { maxBytes: 1000 }, permit, context(BOT_A, 1))).rejects.toMatchObject({ code: "too_large" });
  });

  test("limits hold: pids are capped and a stale authority (old fence or replay) is refused", async () => {
    const { stdout } = await sh(a, "n=0; for i in $(seq 300); do sleep 30 & n=$((n+1)); done 2>/dev/null; jobs -p | wc -l; kill $(jobs -p) 2>/dev/null; true", 60_000);
    expect(Number(stdout.trim())).toBeLessThan(DEFAULT_LIMITS.pids);
    const stale = context(BOT_A, 1);
    stale.authority.fence = 0;
    await expect(provider.listFiles(a, ".", permit, stale)).rejects.toMatchObject({ code: "authority_refused" });
  });

  test("a setsid child is reported unclean, or ends with its command on gVisor; stop keeps the workspace for the next generation", async () => {
    // Barrier: the child writes its pid only after setsid, so it has left the group before bash exits.
    const { exit } = await sh(a, "rm -f /tmp/sid; (setsid sh -c 'echo $$ > /tmp/sid; exec sleep 300' > /dev/null 2>&1 < /dev/null &); while [ ! -s /tmp/sid ]; do :; done; echo started");
    // gVisor's namespace jail gives each command its own PID namespace, which ends with the command.
    expect(exit.clean).toBe(runtime === "runsc");
    await provider.stop({ botId: BOT_A, providerRef: a.providerRef, generation: 1 }, { ownerKey: OWNER_A, fence: fence + 1 }, AbortSignal.timeout(30_000));
    expect(await engine.inspectContainer(a.providerRef)).toBeNull();
    a = await ensure(BOT_A, OWNER_A, 2);
    expect(a).toMatchObject({ generation: 2, fresh: true });
    expect((await sh(a, "cat /workspace/w; grep -l '^sleep' /proc/[0-9]*/comm 2>/dev/null || echo NONE")).stdout).toBe("ok\nNONE\n");
    // The old generation's token no longer opens anything.
    await expect(provider.listFiles({ ...a, generation: 1 }, ".", permit, context(BOT_A, 1))).rejects.toThrow();
  });

  test("another bot cannot reach this computer, and another owner cannot take its names", async () => {
    const b = await ensure(BOT_B, OWNER_B, 1);
    const ipA = (await engine.inspectContainer(a.providerRef))!.ip!;
    const { stdout } = await sh(b, `timeout 3 bash -c "echo > /dev/tcp/${ipA}/4100" 2>/dev/null && echo OPEN || echo CLOSED; ls /workspace`);
    expect(stdout).toContain("CLOSED");
    expect(stdout).not.toContain("w\n");
    await expect(provider.provision({ botId: BOT_A, ownerKey: OWNER_B, generation: 3, fence: fence + 1, egress: NO_EGRESS }, permit, context(BOT_A, 3))).rejects.toMatchObject({ name: "SandboxUnavailableError" });
    expect((await engine.inspectContainer(a.providerRef))?.running).toBe(true);
  });

  test("stopping a long-running CLI still reports a clean exit, so the computer is kept", async () => {
    const contextA = context(BOT_A, 3);
    const ref = await provider.provision({ botId: BOT_A, ownerKey: OWNER_A, generation: 3, fence, egress: NO_EGRESS, profile: "agent" }, permit, contextA);
    await provider.prepare(ref, permit, contextA);
    const session = await provider.openAgentStdio(ref, { profile: "ownbot-test-agent" }, permit, contextA);
    const events = session.events[Symbol.asyncIterator]();
    await session.writeStdin(Buffer.from("ready"));
    expect(await events.next()).toMatchObject({ value: { type: "stdout" } });
    // Codex, Gemini and OpenCode run until the adapter closes them: the end must not cut the exit frame.
    session.stop();
    const frames = [];
    for (let next = await events.next(); !next.done; next = await events.next()) frames.push(next.value);
    expect(frames.at(-1)).toMatchObject({ type: "exit", clean: true });
    expect((await engine.inspectContainer(ref.providerRef))?.running).toBe(true);
  });

  test("the agent image streams stdin to its catalog program and the supervisor stops it", async () => {
    const contextA = context(BOT_A, 3);
    const ref = await provider.provision({ botId: BOT_A, ownerKey: OWNER_A, generation: 3, fence, egress: NO_EGRESS, profile: "agent" }, permit, contextA);
    await provider.prepare(ref, permit, contextA);
    const session = await provider.openAgentStdio(ref, { profile: "ownbot-test-agent" }, permit, contextA);
    try {
      const events = session.events[Symbol.asyncIterator]();
      const data = Buffer.from("CLI stdio test");
      await session.writeStdin(data);
      expect(await events.next()).toMatchObject({ value: { type: "stdout", data: data.toString("base64") } });
      await provider.stop(ref, { ownerKey: OWNER_A, fence: fence + 1 }, AbortSignal.timeout(30_000));
      await expect(events.next()).rejects.toMatchObject({ name: "AgentStdioError", reason: "connection_lost" });
      expect(await engine.inspectContainer(ref.providerRef)).toBeNull();
    } finally {
      session.stop();
    }
  });
});
