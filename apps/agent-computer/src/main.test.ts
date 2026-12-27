import { EventEmitter, once } from "node:events";
import { Duplex } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ComputerApiOptions } from "./server.ts";

const { spawnSync, createComputerServer, ensureTerminalRunDirectory } = vi.hoisted(() => ({
  ensureTerminalRunDirectory: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0, stdout: "namespace\n" })),
  createComputerServer: vi.fn((_options: ComputerApiOptions) => ({
    listen: (_port: number, _host: string, ready: () => void) => ready(),
  })),
}));

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawnSync }));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), openSync: () => 42 }));
vi.mock("node:net", async (original) => ({
  ...await original<typeof import("node:net")>(),
  connect: () => {
    const socket = Object.assign(new EventEmitter(), { destroy: () => {} });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  },
}));
vi.mock("./guard.ts", () => ({ loadGuard: () => ({ isDumpable: () => 0 }), hardenProcess: () => {} }));
vi.mock("./bootstrap-key.ts", () => ({ readBootstrapKey: async () => "a".repeat(64) }));
vi.mock("./workspace.ts", () => ({ createWorkspace: () => ({}) }));
vi.mock("./terminal.ts", () => ({ ensureTerminalRunDirectory }));
vi.mock("./server.ts", () => ({ createComputerServer, readyFields: () => ({ bootMs: 1, offline: false }) }));

test("startup probes the jail once and publishes its mode in the ready log and health responses", async () => {
  vi.stubEnv("OWNBOT_BOT_ID", "00000000-0000-4000-8000-000000000001");
  vi.stubEnv("OWNBOT_GENERATION", "1");
  vi.stubEnv("OWNBOT_WEB_ACCESS", "true");
  vi.stubEnv("OWNBOT_MANAGED_DESKTOP", undefined);
  vi.stubEnv("OWNBOT_TEAM_COMPUTER", undefined);
  vi.stubEnv("OWNBOT_SANDBOX_PROFILE", undefined);
  const signals = ["SIGINT", "SIGTERM"] as const;
  const listeners = signals.map((signal) => process.listeners(signal));
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    stderr.mockRestore();
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!listeners[index]?.includes(listener)) process.removeListener(signal, listener);
      }
    });
  });

  await import("./main.ts");
  await vi.waitFor(() => expect(createComputerServer).toHaveBeenCalledOnce());
  // Before any command can run, so every jailed command hides the Terminal's sockets.
  expect(ensureTerminalRunDirectory).toHaveBeenCalledOnce();
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"event":"computer.ready"'), undefined);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"shellIsolation":"namespace"'), undefined);

  const { createComputerServer: createServer } = await vi.importActual<typeof import("./server.ts")>("./server.ts");
  const server = createServer(createComputerServer.mock.calls[0]![0]);
  for (let request = 0; request < 2; request++) {
    const response: Buffer[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) { response.push(chunk); callback(); },
    });
    try {
      const done = once(socket, "finish", { signal: AbortSignal.timeout(2_000) });
      server.emit("connection", socket);
      socket.push("GET /health HTTP/1.1\r\nHost: computer\r\nConnection: close\r\n\r\n");
      await done;
      const health = Buffer.concat(response).toString();
      expect(health).toMatch(/^HTTP\/1\.1 200/);
      expect(health).toContain('"shellIsolation":"namespace"');
    } finally {
      socket.destroy();
    }
  }
  expect(spawnSync).toHaveBeenCalledOnce();
  expect(spawnSync).toHaveBeenCalledWith("/opt/ownbot/bin/ownbot-jail", ["--probe"], expect.objectContaining({ cwd: "/workspace" }));
});
