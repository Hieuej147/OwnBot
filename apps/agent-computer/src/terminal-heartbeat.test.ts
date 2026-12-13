import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { IncomingMessage } from "node:http";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { serveTerminal } from "./terminal.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("the terminal sends 30-second pings through a quiet connection", async () => {
  vi.useFakeTimers();
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  vi.spyOn(process, "getgid").mockReturnValue(1000);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: () => child.emit("close"),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const write = vi.fn();
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) { write(chunk); callback(); },
  });
  const finished = serveTerminal({
    method: "GET",
    headers: {
      upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-protocol": "binary",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  } as IncomingMessage, socket, Buffer.alloc(0));
  const closed = once(socket, "close");
  try {
    child.emit("spawn");
    expect(write.mock.calls[0]?.[0].toString()).toMatch(/^HTTP\/1\.1 101 /);
    write.mockClear();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from([0x89, 0]));

    // A browser pong is masked and stays out of the PTY stream.
    socket.push(Buffer.from([0x8a, 0x80, 1, 2, 3, 4]));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.destroyed).toBe(false);
    expect(child.stdin.readableLength).toBe(0);
    expect(write).toHaveBeenCalledTimes(2);

    // As with websockify, a missing pong by itself does not close the socket.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.destroyed).toBe(false);
    expect(write).toHaveBeenCalledTimes(3);
  } finally {
    socket.destroy();
    await closed;
    await finished;
  }
  expect(vi.getTimerCount()).toBe(0);
});
