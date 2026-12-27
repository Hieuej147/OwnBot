import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { computerSpec, DEFAULT_LIMITS, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { computerCgroup, dockerTestRuntime } from "./docker-test-runtime.ts";
import { authorityPayload } from "../../contracts/src/sandbox.ts";
import type { DesktopOperation } from "../../contracts/src/sandbox-desktop.ts";
import { desktopKey, signDesktopOperation } from "../../contracts/src/sandbox-desktop.node.ts";

// Build with apps/agent-computer/build-image.sh. Set SANDBOX_TEST_IMAGE to the printed image ID.
// Requires Linux cgroup v2 for the desktop resource check.
// VERIFY_COMPUTER_IMAGE=1 pnpm exec vitest run packages/testkit/src/computer-image.docker.test.ts

const image = process.env.SANDBOX_TEST_IMAGE || "ownbot-agent-computer:6.2";
const botId = randomUUID();
const token = "d".repeat(64);
const runtime = dockerTestRuntime();
const config = {
  deployment: `s2${Date.now().toString(36)}`, image, proxyImage: "unused", egressDns: [],
  masterKey: "m".repeat(48), limits: DEFAULT_LIMITS, runtime,
};
// The offline network has no proxy. A runsc computer still needs an address for its proxy host entry.
const spec = computerSpec(config, { ownerKey: "a".repeat(64), botId, generation: 1, proxyAddress: "192.0.2.1" });
const { volume: workspace, browserProfile } = resourceNames(config, botId);
// The engine accepts only managed network names. An internal network has no route out.
const offline = `ownbot-offline-${botId}`;

function docker(args: string[], input?: string, timeout = 5_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout });
  if (result.status !== 0) throw new Error(result.stderr.trim() || result.error?.message || `Docker exited with status ${result.status}`);
  return result.stdout;
}

function request(path: string, body?: object, desktopOperation?: DesktopOperation) {
  const issuedAt = Date.now();
  const authority = {
    userId: botId, botId, runId: botId, generation: 1, fence: 1,
    operationId: randomUUID(), issuedAt, expiresAt: issuedAt + 20_000,
  };
  const payload = desktopOperation ? {
    authority, operation: desktopOperation, signature: signDesktopOperation(desktopKey(token), authority, desktopOperation),
  } : body && {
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
  `], JSON.stringify({ path, token, payload }), 25_000);
  const { status, text } = JSON.parse(output) as { status: number; text: string };
  expect(status, text).toBe(200);
  return text;
}

describe.skipIf(process.env.VERIFY_COMPUTER_IMAGE !== "1")("bot computer image on Docker", () => {
  const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(runtime));
  let attemptedCreate = false;

  beforeAll(async () => {
    docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    // Use the production container options, substituting a completely offline network.
    attemptedCreate = true;
    docker(["network", "create", "--internal", offline]);
    await engine.createContainer({
      ...spec,
      body: {
        ...spec.body,
        HostConfig: { ...spec.body.HostConfig, NetworkMode: offline },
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
      docker(["network", "rm", offline]);
      docker(["volume", "rm", workspace, browserProfile]);
    }
  });

  test("includes the Chromium desktop and document tools", () => {
    const versions = docker(["exec", spec.name, "bash", "-ec", [
      // command -v with several names succeeds when only some exist: check each one.
      "for tool in Xvfb x11vnc websockify fluxbox wmctrl xdotool xclip xsel curl git rg fd ssh jq sqlite3 tmux pdftotext pdfinfo pandoc convert agent-browser uv uvx gh pip npm npx corepack gcc pkg-config soffice mousepad ffmpeg; do command -v \"$tool\" >/dev/null || { echo \"missing $tool\" >&2; exit 1; }; done",
      "chromium --version",
      "agent-browser --version",
      "pip --version && npm --version && npx --version && corepack --version",
      "gcc --version && pkg-config --version && soffice --version && ffmpeg -version",
      "tesseract --list-langs | grep -Fx vie",
      "MPLBACKEND=Agg python -I -c 'import contourpy, cycler, dateutil, docx, fontTools, kiwisolver, lxml.etree, matplotlib, numpy, openpyxl, packaging, pandas, PIL.Image, pptx, pyparsing, typing_extensions, tzdata, xlsxwriter'",
      "python -I -c 'import ctypes, openpyxl; ctypes.CDLL(\"/usr/local/lib/libownbot-xcapture.so\")'",
      "locale -a | grep -Fx zh_CN.utf8",
      "! command -v apt-get",
    ].join("\n")], undefined, 20_000);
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

  test("installs local packages in the workspace and executes builds outside noexec tmpfs", { timeout: 30_000 }, () => {
    const command = String.raw`set -eu
test "$(id -u)" = 1000
test "$PATH" = /usr/local/bin:/usr/bin:/bin:/workspace/.local/bin
test "$UV_TOOL_BIN_DIR" = /workspace/.local/bin
test "$UV_CACHE_DIR" = /workspace/.cache/uv
test "$TMPDIR" = /workspace/.cache/tmp
fixture=$(mktemp -d "$TMPDIR/install-fixture.XXXXXX")
cd "$fixture"
python - <<'PYWHEEL'
import zipfile
dist = "ownbot_fixture-1.0.dist-info"
with zipfile.ZipFile("ownbot_fixture-1.0-py3-none-any.whl", "w") as wheel:
    wheel.writestr("ownbot_fixture.py", "VALUE = 42\n")
    wheel.writestr(dist + "/METADATA", "Metadata-Version: 2.1\nName: ownbot-fixture\nVersion: 1.0\n")
    wheel.writestr(dist + "/WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
    wheel.writestr(dist + "/RECORD", "")
PYWHEEL
PIP_NO_INDEX=1 pip install ./ownbot_fixture-1.0-py3-none-any.whl
python -c 'import ownbot_fixture as m; assert m.VALUE == 42 and m.__file__.startswith("/workspace/.local/")'
python -m venv project-venv
project-venv/bin/python -m pip --version
mkdir package
printf '%s\n' '{"name":"ownbot-local-fixture","version":"1.0.0"}' > package/package.json
npm --offline --ignore-scripts install --global ./package
test -f /workspace/.local/lib/node_modules/ownbot-local-fixture/package.json
printf '%s\n' 'int main(void) { return 0; }' | gcc -x c - -o "$fixture/compiled"
"$fixture/compiled"
printf 'workspace install OK\n'`;
    const result = request("/exec", { command, timeoutMs: 20_000 }).trim().split("\n").map((line) => JSON.parse(line));
    expect(result.map(({ data }) => data).join("")).toContain("workspace install OK");
    expect(result.at(-1)).toMatchObject({ type: "exit", code: 0 });
  });

  test("converts a Vietnamese DOCX to PDF and PNG as user 1000 with independent headless profiles", { timeout: 50_000 }, () => {
    const output = docker(["exec", "--user", "1000:1000", spec.name, "sh", "-ec", [
      'test "$(id -u)" = 1000',
      'a=$(mktemp -d /workspace/office-a.XXXXXX)',
      'b=$(mktemp -d /workspace/office-b.XXXXXX)',
      String.raw`python -I -c 'from docx import Document; import sys; d=Document(); d.add_paragraph("Xin chào Việt Nam"); d.save(sys.argv[1])' /workspace/office-fixture.docx`,
      'soffice "-env:UserInstallation=file://$a/profile" --headless --convert-to pdf --outdir "$a" /workspace/office-fixture.docx & first=$!',
      'soffice "-env:UserInstallation=file://$b/profile" --headless --convert-to pdf --outdir "$b" /workspace/office-fixture.docx & second=$!',
      'wait "$first"',
      'wait "$second"',
      'for dir in "$a" "$b"; do pdftotext "$dir/office-fixture.pdf" - | grep -F "Xin chào Việt Nam"; pdftoppm -png "$dir/office-fixture.pdf" "$dir/page"; test -s "$dir/page-1.png"; done',
    ].join("\n")], undefined, 35_000);
    expect(output).toContain("Xin chào Việt Nam");
  });

  test("starts the private desktop and runs a brokered Writer document alongside Chromium", { timeout: 85_000 }, async () => {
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
    // A bot can plant files in its user installation. They must stay out of trusted helper startup.
    docker(["exec", "--user", "1000:1000", spec.name, "sh", "-ec", [
      "mkdir -p /workspace/.local/lib/python3.11/site-packages /workspace/.local/bin",
      String.raw`printf '%s\n' 'open("/tmp/user-module-loaded", "w").close()' > /workspace/.local/lib/python3.11/site-packages/sitecustomize.py`,
      String.raw`for name in node ownbot-fixture-opener; do printf '%s\n' "#!/bin/sh" "touch /tmp/user-executable-loaded" > "/workspace/.local/bin/$name"; chmod +x "/workspace/.local/bin/$name"; done`,
    ].join("\n")]);
    const managed = JSON.parse(request("/jobs/start", { command: "printf clean", timeoutMs: 4_000 }));
    await expect.poll(() => JSON.parse(request("/jobs/status", { jobId: managed.jobId })), { timeout: 8_000 })
      .toMatchObject({ status: "completed", stdout: "clean", exitCode: 0 });
    const isolated = docker(["exec", "--env", "PYTHONPATH=/workspace/.local/lib/python3.11/site-packages",
      "--env", "PATH=/usr/local/bin:/usr/bin:/bin:/workspace/.local/bin", spec.name, "python", "-I", "-c",
      'import importlib.util, shutil; spec = importlib.util.find_spec("sitecustomize"); assert spec is None or not spec.origin.startswith("/workspace/"); print(shutil.which("node"))']);
    expect(isolated.trim()).toBe("/usr/local/bin/node");
    const control = docker(["exec", spec.name, "python", "-I", "-c", [
      "import runpy, shutil, os",
      'control = runpy.run_path("/usr/local/bin/ownbot-computer-control")',
      'os.environ["PATH"] += ":/workspace/.local/bin"',
      'assert shutil.which("ownbot-fixture-opener", path=control["child_env"](":1")["PATH"]) is None',
    ].join("\n")]);
    expect(control).toBe("");
    await engine.startDesktop(spec.name, desktopKey(token), "a".repeat(64));
    await expect.poll(() => {
      probe();
      return desktop("test", "-S", "/opt/ownbot/desktop-run/broker.sock");
    }, { timeout: 25_000 }).toBe("");
    expect(desktop("stat", "-c", "%u:%g:%a", "/opt/ownbot/desktop-run/session/screen-targets").trim()).toBe("1001:1001:600");
    expect(JSON.parse(request("/v1/desktop/attach", {}))).toMatchObject({ desktop: true });
    expect(desktop("sh", "-ec", 'test ! -x /workspace; test ! -e /tmp/user-module-loaded; test ! -e /tmp/user-executable-loaded')).toBe("");
    expect(docker(["exec", "--user", "1000:1000", spec.name, "sh", "-ec",
      "test ! -r /opt/ownbot/desktop-run/session/Xauthority; test ! -r /var/lib/ownbot-desktop/chromium"])).toBe("");
    docker(["exec", spec.name, "python", "-I", "-c",
      'from docx import Document; d=Document(); d.add_paragraph("Viewer fixture"); d.save("/workspace/viewer-fixture.docx")']);
    expect(JSON.parse(request("/actions", undefined, { command: "actions", actions: [
      { kind: "open_app", app: "writer", path: "/workspace/viewer-fixture.docx" },
    ] }))).toEqual({ ok: true });
    await expect.poll(() => desktop("sh", "-ec",
      "DISPLAY=:1 XAUTHORITY=/opt/ownbot/desktop-run/session/Xauthority wmctrl -l"), { timeout: 12_000 }).toContain("LibreOffice Writer");
    // A document app shares the browser's user. It must not read the profile or start another program.
    const confined = desktop("env", "DISPLAY=:1", "XAUTHORITY=/opt/ownbot/desktop-run/session/Xauthority", "python", "-I", "-c", [
      "import os, runpy, socket, subprocess, sys",
      'app = runpy.run_path("/usr/local/bin/ownbot-open-app")',
      'app["confine"]()',
      "def denied(action):",
      "    try: return action() is False",
      "    except OSError: return True",
      // Landlock refuses other programs. On gVisor, which has no Landlock, a program the app
      // starts gets the app's namespaces, so it cannot read the profile or the workspace either.
      'started = lambda: subprocess.run(["/bin/sh", "-c", "ls /var/lib/ownbot-desktop/chromium || ls /workspace"], capture_output=True).returncode == 0',
      'print(denied(lambda: os.listdir("/var/lib/ownbot-desktop/chromium")), denied(lambda: os.listdir("/opt/ownbot/desktop-run/session")),',
      '      denied(started), denied(lambda: open("/var/lib/ownbot-desktop/home/x", "w")), denied(lambda: os.listdir("/workspace")),',
      '      denied(lambda: socket.create_connection(("192.0.2.1", 80), timeout=2)), denied(lambda: open(os.environ["XAUTHORITY"], "rb").close()))',
    ].join("\n"));
    expect(confined.trim()).toBe("True True True True True True False");
    for (const label of ["Browser", "Text Editor", "Writer", "Calc", "Impress"]) {
      expect(desktop("cat", "/etc/ownbot/fluxbox/menu")).toContain(`[exec] (${label})`);
    }
    const [peak, pids, events] = computerCgroup(spec.name, ["memory.peak", "pids.current", "memory.events"], runtime);
    const shm = docker(["exec", spec.name, "sh", "-ec", "df -B1 --output=used /dev/shm | tail -1"]);
    const usage = [peak, pids, shm, /^oom_kill (\d+)$/m.exec(events!)?.[1]].map(Number);
    expect(usage[0]).toBeLessThan(DEFAULT_LIMITS.memoryBytes);
    expect(usage[1]).toBeLessThan(DEFAULT_LIMITS.pids);
    expect(usage[2]).toBeLessThan(spec.body.HostConfig.ShmSize);
    expect(usage[3]).toBe(0);
  });
});
