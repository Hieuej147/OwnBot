import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createComputerServer } from "./server.ts";
import { COMMAND_ENV, COMMAND_PATH, SYSTEM_PATH, filterStrayProcesses, readProcesses, type ProcessInfo } from "./shell.ts";
import { ensureTerminalRunDirectory, isTerminalUser } from "./terminal.ts";

test("only uid and gid 1000 can open a terminal", () => {
  expect(isTerminalUser(1000, 1000)).toBe(true);
  for (const [uid, gid] of [[1001, 1001], [0, 0], [1000, 1001], [1001, 1000]] as const) {
    expect(isTerminalUser(uid, gid)).toBe(false);
  }
});

test("the Terminal's run directory is created private to the computer user and refused otherwise", () => {
  const parent = mkdtempSync(join(tmpdir(), "ownbot-terminal-run-"));
  try {
    const uid = process.getuid!();
    const directory = join(parent, "terminal");
    ensureTerminalRunDirectory(directory, uid);
    ensureTerminalRunDirectory(directory, uid);
    expect(() => ensureTerminalRunDirectory(directory, uid + 1)).toThrow("Terminal run directory is invalid");
    chmodSync(directory, 0o755);
    expect(() => ensureTerminalRunDirectory(directory, uid)).toThrow("Terminal run directory is invalid");
    symlinkSync(parent, join(parent, "link"));
    expect(() => ensureTerminalRunDirectory(join(parent, "link"), uid)).toThrow("Terminal run directory is invalid");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a check the host runs inside the container is not a stray; a process reparented to init is", () => {
  const processes: ProcessInfo[] = [
    { pid: 1, ppid: 0, session: 1, state: "S", uid: 0 },
    { pid: 100, ppid: 1, session: 100, state: "S", uid: 1000 },
    { pid: 600, ppid: 0, session: 600, state: "S", uid: 1000 },
    { pid: 601, ppid: 600, session: 600, state: "S", uid: 1000 },
    { pid: 700, ppid: 1, session: 700, state: "S", uid: 1000 },
  ];
  expect(filterStrayProcesses(processes, new Set(), 100)).toEqual([700]);
});

test("stray filter protects attributed terminal descendants and catches unattributed escapes", () => {
  const bridgePid = 200;
  const ptyChildPid = 201;
  const selfPid = 100;
  const processes: ProcessInfo[] = [
    { pid: 1, ppid: 0, session: 1, state: "S", uid: 0 },
    { pid: selfPid, ppid: 1, session: selfPid, state: "S", uid: 1000 },
    { pid: bridgePid, ppid: selfPid, session: selfPid, state: "S", uid: 1000 },
    { pid: ptyChildPid, ppid: bridgePid, session: ptyChildPid, state: "S", uid: 1000 },
    { pid: 202, ppid: ptyChildPid, session: ptyChildPid, state: "S", uid: 1000 },
    { pid: 203, ppid: ptyChildPid, session: 203, state: "S", uid: 1000 },
    { pid: 300, ppid: selfPid, session: selfPid, state: "Z", uid: 1000 },
    { pid: 400, ppid: 1, session: 400, state: "S", uid: 1001 },
    { pid: 500, ppid: 1, session: 500, state: "S", uid: 1000 },
  ];

  const bridgePids = new Set([bridgePid]);
  expect(filterStrayProcesses(processes, bridgePids, selfPid)).toEqual([500]);
  expect(filterStrayProcesses(processes, new Set(), selfPid)).toEqual([bridgePid, ptyChildPid, 202, 203, 500]);
});

test.skipIf(process.platform !== "linux" || !isTerminalUser())("the Python PTY runs an interactive shell and applies resize messages", async () => {
  const script = fileURLToPath(new URL("./terminal-pty.py", import.meta.url));
  const child = spawn("/usr/bin/python3", ["-I", script, COMMAND_PATH], {
    cwd: import.meta.dirname,
    env: { ...COMMAND_ENV, PATH: SYSTEM_PATH, TERM: "xterm-256color" },
  });
  const complete = once(child, "close", { signal: AbortSignal.timeout(5_000) });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const command = Buffer.from([
    "test -t 0 && test -z \"$DISPLAY\" && printf 'UID=%s SIZE=%s\\n' \"$(id -u)\" \"$(stty size)\"",
    "printf 'BIN=%s USERBASE=%s TMP=%s\\n' \"$PATH\" \"$PYTHONUSERBASE\" \"$TMPDIR\"",
    "exit",
    "",
  ].join("\n"));
  const packet = Buffer.alloc(command.length + 10);
  packet.writeUInt16BE(5, 0);
  packet[2] = 1;
  packet.writeUInt16BE(93, 3);
  packet.writeUInt16BE(34, 5);
  packet.writeUInt16BE(command.length + 1, 7);
  command.copy(packet, 10);
  child.stdin.write(packet);
  try {
    expect(await complete).toEqual([0, null]);
    expect(output).toContain("\rUID=1000 SIZE=34 93\r\n");
    expect(output).toContain("BIN=/usr/local/bin:/usr/bin:/bin:/workspace/.local/bin USERBASE=/workspace/.local TMP=/workspace/.cache/tmp\r\n");
  } finally {
    child.stdin.destroy();
    child.kill("SIGTERM");
  }
});

test.skipIf(process.platform !== "linux" || !isTerminalUser())("a daemon the Terminal starts (tmux) stays the Terminal's after the shell exits, not a stray", async () => {
  const script = fileURLToPath(new URL("./terminal-pty.py", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "ownbot-terminal-daemon-"));
  const pidFile = join(directory, "daemon.pid");
  const child = spawn("/usr/bin/python3", ["-I", script, COMMAND_PATH], {
    cwd: import.meta.dirname,
    env: { ...COMMAND_ENV, PATH: SYSTEM_PATH, TERM: "xterm-256color" },
  });
  const exited = once(child, "exit");
  const outputClosed = once(child.stdout, "close");
  child.stdout.resume();
  // Like `tmux new -d`: the server forks, leaves the terminal's session and its parent exits.
  const command = Buffer.from(`(setsid sleep 30 & echo $! > ${pidFile}); exit\n`);
  const packet = Buffer.alloc(command.length + 3);
  packet.writeUInt16BE(command.length + 1, 0);
  command.copy(packet, 3);
  child.stdin.write(packet);
  let daemon = 0;
  try {
    // The terminal ends for its viewer once the shell exits.
    await outputClosed;
    daemon = Number(readFileSync(pidFile, "utf8"));
    const processes = readProcesses();
    expect(processes.find(({ pid }) => pid === daemon)?.ppid).toBe(child.pid);
    expect(filterStrayProcesses(processes, new Set([child.pid!]), process.pid)).not.toContain(daemon);
    expect(child.exitCode).toBeNull();
    process.kill(daemon, "SIGKILL");
    daemon = 0;
    expect(await exited).toEqual([0, null]);
  } finally {
    if (daemon) process.kill(daemon, "SIGKILL");
    child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
});

const TOKEN = "c".repeat(64);
const BOT = "11111111-1111-4111-8111-111111111111";

function openTerminalUpgrade(url: string, token: string = TOKEN): Promise<{ response: IncomingMessage; socket: Duplex }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${url}/v1/terminal`, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        "sec-websocket-protocol": "binary",
        authorization: `Bearer ${token}`,
      },
      agent: false,
    });
    req.on("error", reject);
    req.on("response", (res) => {
      reject(new Error(`Upgrade rejected with status ${res.statusCode}`));
    });
    req.on("upgrade", (response, socket) => {
      resolve({ response, socket });
    });
    req.end();
  });
}

function probeTerminalUpgrade(url: string, token: string = TOKEN): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${url}/v1/terminal`, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        "sec-websocket-protocol": "binary",
        authorization: `Bearer ${token}`,
      },
      agent: false,
    });
    req.on("error", reject);
    req.on("response", (res) => {
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 101 });
    });
    req.end();
  });
}

describe.skipIf(process.platform !== "linux" || !isTerminalUser())("terminal server concurrency", () => {
  let root: string;
  let rootFd: number;
  let server: ReturnType<typeof createComputerServer>;
  let url: string;

  const signed = {
    authority: {
      userId: "22222222-2222-4222-8222-222222222222",
      botId: BOT,
      runId: "33333333-3333-4333-8333-333333333333",
      generation: 1,
      fence: 0,
      operationId: "55555555-5555-4555-8555-555555555555",
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
    },
    signature: "a".repeat(64),
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "ownbot-term-test-"));
    rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    const workspace = {
      list: () => ({ entries: [], truncated: false }),
      download: () => ({ stream: null, size: 0 }),
      read: () => ({ content: "x", truncated: false }),
      write: () => ({ bytes: 1 }),
      writeRaw: async () => ({ bytes: 1 }),
      verifyNativePath: () => {},
      openDirectory: () => openSync(root, constants.O_RDONLY | constants.O_DIRECTORY),
    };
    server = createComputerServer({
      token: TOKEN,
      workspace,
      checkAuthority: () => true,
      terminalCwd: root,
      // The host PID namespace is never clean; the docker test checks strays inside a computer.
      strays: () => [],
      health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    closeSync(rootFd);
    rmSync(root, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("the terminal can open while an exec is running and an exec can run while the terminal is open", async () => {
    const fifoPath = join(root, "gate.fifo");
    spawnSync("mkfifo", [fifoPath]);

    // 1. Start an exec command that blocks at the controllable FIFO gate.
    const execPromise = fetch(`${url}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...signed,
        command: `echo started; cat "${fifoPath}"`,
        timeoutMs: 10_000,
      }),
    });

    const response = await execPromise;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let initialText = "";
    while (!initialText.includes("started")) {
      const { done, value } = await reader.read();
      if (done) break;
      initialText += new TextDecoder().decode(value);
    }
    expect(initialText).toContain("started");

    // 2. The terminal can open while exec is running.
    const terminal = await openTerminalUpgrade(url);
    expect(terminal.response.statusCode).toBe(101);

    // 3. Release the FIFO gate so the first exec can complete.
    writeFileSync(fifoPath, "done\n");
    let remaining = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining += new TextDecoder().decode(value);
    }
    expect(remaining).toContain('"clean":true');

    // 4. An exec can run while the terminal is open.
    const secondExec = await fetch(`${url}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...signed,
        command: "echo running-while-terminal-open",
        timeoutMs: 5_000,
      }),
    });
    expect(secondExec.status).toBe(200);
    const secondOutput = await secondExec.text();
    expect(secondOutput).toContain("running-while-terminal-open");
    expect(secondOutput).toContain('"clean":true');

    // 5. File operations are also not blocked while terminal is open.
    const listRes = await fetch(`${url}/files/list`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ...signed, path: "." }),
    });
    expect(listRes.status).toBe(200);

    terminal.socket.destroy();
  });

  test("closing the browser side ends the terminal so a new one can open", async () => {
    const first = await openTerminalUpgrade(url);
    // Wait for the shell so the server side is past spawn and reading the socket.
    await once(first.socket, "data");
    first.socket.end();
    // Upgraded HTTP sockets are half-open; the server must close its side on end.
    await expect.poll(async () => (await probeTerminalUpgrade(url)).status, { timeout: 5_000 }).toBe(101);
  });

  test("a second terminal is refused while one is open", async () => {
    const first = await openTerminalUpgrade(url);
    expect(first.response.statusCode).toBe(101);

    const second = await probeTerminalUpgrade(url);
    expect(second.status).toBe(404);

    first.socket.destroy();
  });
});
