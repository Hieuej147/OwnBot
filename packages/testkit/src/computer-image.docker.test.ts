import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { computerSpec, DEFAULT_LIMITS, resourceNames } from "../../../apps/supervisor/src/spec.ts";
import { authorityPayload } from "../../contracts/src/sandbox.ts";
import { desktopKey } from "../../contracts/src/sandbox-desktop.node.ts";

// Build with apps/agent-computer/build-image.sh. Set SANDBOX_TEST_IMAGE to the printed image ID.
// VERIFY_COMPUTER_IMAGE=1 pnpm exec vitest run packages/testkit/src/computer-image.docker.test.ts
const image = process.env.SANDBOX_TEST_IMAGE || "ownbot-agent-computer:6.1";
const botId = randomUUID();
const token = "d".repeat(64);
const config = {
  deployment: `s2${Date.now().toString(36)}`, image, proxyImage: "unused", egressDns: [],
  masterKey: "m".repeat(48), limits: DEFAULT_LIMITS,
};
const spec = computerSpec(config, { ownerKey: "a".repeat(64), botId, generation: 1 });
const { volume: workspace, browserProfile } = resourceNames(config, botId);

function docker(args: string[], input?: string) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout: 5_000 });
  if (result.status !== 0) throw new Error(result.stderr.trim() || result.error?.message || `Docker exited with status ${result.status}`);
  return result.stdout;
}

function request(path: string, body?: object) {
  const issuedAt = Date.now();
  const authority = {
    userId: botId, botId, runId: botId, generation: 1, fence: 1,
    operationId: randomUUID(), issuedAt, expiresAt: issuedAt + 20_000,
  };
  const payload = body && {
    ...body, authority, signature: createHmac("sha256", token).update(authorityPayload(authority)).digest("hex"),
  };
  const output = docker(["exec", "-i", spec.name, "node", "--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    const { path, token, payload } = JSON.parse(readFileSync(0, "utf8"));
    const response = await fetch("http://127.0.0.1:4100" + path, payload && {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    process.stdout.write(JSON.stringify({ status: response.status, text: await response.text() }));
  `], JSON.stringify({ path, token, payload }));
  const { status, text } = JSON.parse(output) as { status: number; text: string };
  expect(status, text).toBe(200);
  return text;
}

describe.skipIf(process.env.VERIFY_COMPUTER_IMAGE !== "1")("bot computer image on Docker", () => {
  const engine = createDockerEngine();
  let attemptedCreate = false;

  beforeAll(async () => {
    docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    // Use the production container options, substituting a completely offline network.
    attemptedCreate = true;
    await engine.createContainer({
      ...spec,
      body: {
        ...spec.body, Env: spec.body.Env.filter((entry) => !entry.startsWith("OWNBOT_MANAGED_DESKTOP=")),
        HostConfig: { ...spec.body.HostConfig, NetworkMode: "none" },
      },
    });
    await engine.startContainer(spec.name, `${token}\n`);
    // expect.poll is not available in hooks: wait for the API by hand, then assert once.
    const deadline = Date.now() + 15_000;
    let health: unknown;
    while (Date.now() < deadline) {
      try {
        health = JSON.parse(request("/health"));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    expect(health).toMatchObject({ ready: true, guard: true, offline: true, workspace: true });
  });

  afterAll(async () => {
    if (!attemptedCreate) return;
    try {
      await engine.removeContainer(spec.name);
    } finally {
      docker(["volume", "rm", workspace, browserProfile]);
    }
  });

  test("includes the Chromium desktop and document tools", () => {
    const versions = docker(["exec", spec.name, "bash", "-ec", [
      "command -v Xvfb x11vnc websockify fluxbox wmctrl xdotool xclip xsel curl git rg fd ssh jq sqlite3 pdftotext pdfinfo pandoc convert agent-browser uv uvx gh",
      "chromium --version",
      "agent-browser --version",
      "python -I -c 'import ctypes, openpyxl; ctypes.CDLL(\"/usr/local/lib/libownbot-xcapture.so\")'",
      "locale -a | grep -Fx zh_CN.utf8",
      "! command -v apt-get",
    ].join("\n")]);
    expect(versions).toMatch(/Chromium \d+/);
    expect(versions).toContain("0.41.0");
  });

  test("maintains the guarded exec and file API", () => {
    request("/files/write", { path: "notes.txt", content: "Xin chào", append: false });
    const result = request("/exec", { command: "id -u && cat notes.txt && printf ' OK' > from-shell.txt", timeoutMs: 5_000 });
    const frames = result.trim().split("\n").map((line) => JSON.parse(line));
    expect(frames.filter((frame) => frame.type === "stdout").map((frame) => frame.data).join("")).toBe("1000\nXin chào");
    expect(frames.at(-1)).toMatchObject({ type: "exit", code: 0 });
    expect(JSON.parse(request("/files/read", { path: "from-shell.txt", maxBytes: 20 }))).toEqual({ content: " OK", truncated: false });
  });

  test("starts the private desktop independently of the computer API", { timeout: 35_000 }, async () => {
    const desktop = (...args: string[]) => docker(["exec", "--user", "1001:1001", spec.name, ...args]);
    const probe = () => docker([
      "exec", "--user", "1001:1001", "--workdir", "/var/lib/ownbot-desktop/home", spec.name,
      "env", "OWNBOT_MANAGED_DESKTOP=1", "DISPLAY=:1", "XAUTHORITY=/opt/ownbot/desktop-run/session/Xauthority", "ownbot-desktop-ready",
    ]);
    expect(probe).toThrow(/Desktop is not ready/);
    docker(["exec", "--user", "1000:1000", spec.name, "sh", "-ec", [
      "touch /tmp/ownbot /tmp/fluxbox-home",
      "! touch /opt/ownbot/desktop-run/session 2>/dev/null",
    ].join("\n")]);
    desktop("sh", "-ec", [
      "mkdir -m 0700 /opt/ownbot/desktop-run/session",
      "touch /opt/ownbot/desktop-run/session/session.bus /opt/ownbot/desktop-run/broker.sock",
    ].join("\n"));
    await engine.startDesktop(spec.name, desktopKey(token), "a".repeat(64));
    await expect.poll(() => {
      probe();
      return desktop("test", "-S", "/opt/ownbot/desktop-run/broker.sock");
    }, { timeout: 25_000 }).toBe("");
    expect(desktop("stat", "-c", "%u:%g:%a", "/opt/ownbot/desktop-run/session/screen-targets").trim()).toBe("1001:1001:600");
    expect(JSON.parse(request("/health"))).toMatchObject({ ready: true, guard: true });
  });
});
