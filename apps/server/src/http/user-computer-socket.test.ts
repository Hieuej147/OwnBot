import { EventEmitter } from "node:events";
import type { Db } from "@ownbot/db";
import { UserComputerFromServerSchema, type UserComputerFromServer } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { authenticateComputerUpgrade, createComputerSockets } from "./user-computer-socket.ts";

const computerId = "11111111-1111-4111-8111-111111111111";
const identity = { userId: "22222222-2222-4222-8222-222222222222", deviceId: "33333333-3333-4333-8333-333333333333" };
const origin = "https://ownbot.example.test";

const persistence = vi.hoisted(() => ({
  clearUserComputerPresence: vi.fn(async () => {}),
  refreshUserComputerPresence: vi.fn(async () => true),
  pairUserComputer: vi.fn(async (_db: unknown, _socket: { connectionId: string }, _hello?: unknown) => "11111111-1111-4111-8111-111111111111"),
  sendOnCurrentUserComputer: async (_db: unknown, _socket: unknown, send: () => void) => { send(); },
  setUserComputerState: vi.fn(async () => true),
}));
vi.mock("@ownbot/db", async (original) => ({ ...await original<typeof import("@ownbot/db")>(), ...persistence }));

class Socket extends EventEmitter {
  readyState = 1;
  ping = vi.fn((_token: Buffer) => {});
  terminate = vi.fn(() => { this.readyState = 3; this.emit("close"); });
  close = vi.fn(() => this.terminate());
  send(raw: string) {
    this.emit("sent", UserComputerFromServerSchema.parse(JSON.parse(raw)));
  }
  input(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  sent() {
    return new Promise<UserComputerFromServer>((resolve) => this.once("sent", resolve));
  }
}

function peers(clock = Date.now) {
  const sockets = createComputerSockets({} as Db, clock);
  const open = async (helloId?: string, commands?: true, parity?: true, screen?: true, uiTree?: true) => {
    const socket = new Socket();
    sockets.accept(socket as unknown as WebSocket, identity);
    const response = socket.sent();
    socket.input({ type: "hello", computerId: helloId, name: "Test computer", platform: "linux", appVersion: "0.1.0", enabled: true, files: true, commands, parity, screen, uiTree });
    expect(await response).toEqual({ type: "hello-ack", computerId });
    return socket;
  };
  return { sockets, open };
}

test("the relay negotiates tree support and pages without opening screen control", async () => {
  const { sockets, open } = peers();
  const runId = "44444444-4444-4444-8444-444444444444";
  const snapshot = "b".repeat(32);
  const cursor = "c".repeat(32);
  const request = { type: "screen.ui_tree", runId, cursor } as const;
  await open(undefined, undefined, undefined, true);
  const old = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const signal = new AbortController().signal;
  expect(await old.request(request, signal)[Symbol.asyncIterator]().next()).toEqual({
    done: false, value: { type: "error", code: "update_desktop" },
  });
  const socket = await open(computerId, undefined, undefined, true, true);
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const reply = connection.request(request, signal)[Symbol.asyncIterator]();
  const sent = socket.sent();
  const pending = reply.next();
  const message = await sent;
  if (message.type !== "request") throw new Error("Expected request");
  expect(message.request).toEqual(request);
  const page = { type: "screen.ui_tree", snapshot, nextCursor: null, nodes: [], truncated: false };
  socket.input({ type: "frame", id: message.id, frame: page });
  expect(await pending).toEqual({ done: false, value: page });
  expect((await reply.next()).done).toBe(true);
  socket.terminate();
});

test("upgrade accepts only a live bearer key with no cookie and the public Origin or no Origin", async () => {
  const live = `Bearer obd_${"a".repeat(43)}`;
  const revoked = `Bearer obd_${"b".repeat(43)}`;
  const resolve = vi.fn(async (authorization) => authorization === live ? identity : undefined);
  for (const headers of [{}, { cookie: "session=fixture" }, { cookie: "session=fixture", authorization: live },
    { origin: "null", authorization: live }, { origin: "https://foreign.example.test", authorization: live }]) {
    expect(await authenticateComputerUpgrade(headers, origin, resolve)).toBeUndefined();
  }
  expect(resolve).not.toHaveBeenCalled();
  expect(await authenticateComputerUpgrade({ authorization: revoked }, origin, resolve)).toBeUndefined();
  expect(await authenticateComputerUpgrade({ authorization: live }, origin, resolve)).toEqual(identity);
  expect(await authenticateComputerUpgrade({ authorization: live, origin }, origin, resolve)).toEqual(identity);
});

test("reconnection replaces the old peer and a pong extends its deadline", async () => {
  persistence.pairUserComputer.mockClear();
  let now = 0;
  const { sockets, open } = peers(() => now);
  const old = await open();
  const current = await open(computerId);
  expect(old.terminate).toHaveBeenCalledOnce();
  expect(current.terminate).not.toHaveBeenCalled();
  now = 19_999;
  sockets.tick();
  expect(current.ping).not.toHaveBeenCalled();
  now = 20_000;
  sockets.tick();
  expect(current.ping).toHaveBeenCalledOnce();
  now = 69_999;
  current.emit("pong", current.ping.mock.lastCall![0]);
  now += 69_999;
  sockets.tick();
  expect(current.terminate).not.toHaveBeenCalled();
  now++;
  sockets.tick();
  expect(current.terminate).toHaveBeenCalledOnce();
});

test("a lost response is not sent again and abort propagates to the socket", async () => {
  persistence.setUserComputerState.mockClear();
  persistence.clearUserComputerPresence.mockClear();
  const { sockets, open } = peers();
  const socket = await open();
  const identityCall = persistence.pairUserComputer.mock.lastCall!;
  const connection = sockets.get(computerId, identityCall[1].connectionId)!;

  const first = connection.request({ type: "ping" }, new AbortController().signal)[Symbol.asyncIterator]();
  const firstMessage = socket.sent();
  const result = first.next();
  const request = await firstMessage;
  if (request.type !== "request") throw new Error("Expected request");
  socket.input({ type: "frame", id: request.id, frame: { type: "ping", ok: true, at: 100 } });
  expect(await result).toEqual({ done: false, value: { type: "ping", ok: true, at: 100 } });
  expect((await first.next()).done).toBe(true);

  const abort = new AbortController();
  const second = connection.request({ type: "ping" }, abort.signal)[Symbol.asyncIterator]();
  const secondMessage = socket.sent();
  const pending = second.next();
  const sent = await secondMessage;
  if (sent.type !== "request") throw new Error("Expected request");
  const cancelled = socket.sent();
  abort.abort();
  expect((await pending).done).toBe(true);
  expect(await cancelled).toEqual({ type: "cancel", id: sent.id });
  socket.terminate();
});

test("upload waits for consumption before acknowledging a chunk and cancels without replay", async () => {
  const { sockets, open } = peers();
  const socket = await open();
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const signal = new AbortController();
  const upload = connection.request({ type: "files.upload", path: "~/sample.bin" }, signal.signal)[Symbol.asyncIterator]();
  const started = socket.sent();
  const chunk = upload.next();
  const request = await started;
  if (request.type !== "request") throw new Error("Expected upload request");
  const emitted: UserComputerFromServer[] = [];
  socket.on("sent", (message: UserComputerFromServer) => emitted.push(message));
  const data = { type: "data", seq: 0, chunk: "AAEC" };
  socket.input({ type: "frame", id: request.id, frame: data });
  expect(await chunk).toEqual({ done: false, value: data });
  expect(emitted).toEqual([]);
  const ack = socket.sent();
  const pending = upload.next();
  expect(await ack).toEqual({ type: "ack", id: request.id, seq: 0 });
  const cancel = socket.sent();
  signal.abort();
  expect((await pending).done).toBe(true);
  expect(await cancel).toEqual({ type: "cancel", id: request.id });
  expect(emitted.map(({ type }) => type)).toEqual(["ack", "cancel"]);
  socket.terminate();
});

test("download sends one chunk at a time and closes the request after the checksum receipt", async () => {
  const { sockets, open } = peers();
  const socket = await open();
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const sha256 = "a".repeat(64);
  let read = 0;
  const download = connection.request({ type: "files.download", path: "~/sample.bin", mode: "create", bytes: 2, sha256 },
    new AbortController().signal, async function* () {
      yield { type: "data", seq: read++, chunk: "AA==" };
      yield { type: "data", seq: read++, chunk: "AQ==" };
      yield { type: "end" };
    })[Symbol.asyncIterator]();
  const started = socket.sent();
  const pending = download.next();
  const request = await started;
  if (request.type !== "request") throw new Error("Expected download request");
  const respond = (frame: unknown) => socket.input({ type: "frame", id: request.id, frame });
  expect(read).toBe(0);
  const first = socket.sent();
  respond({ type: "ready" });
  expect(await first).toEqual({ type: "data", id: request.id, seq: 0, chunk: "AA==" });
  expect(read).toBe(1);
  const second = socket.sent();
  respond({ type: "ack", seq: 0 });
  expect(await second).toEqual({ type: "data", id: request.id, seq: 1, chunk: "AQ==" });
  const end = socket.sent();
  respond({ type: "ack", seq: 1 });
  expect(await end).toEqual({ type: "end", id: request.id });
  const done = { type: "done", bytes: 2, sha256 };
  respond(done);
  expect(await pending).toEqual({ done: false, value: done });
  expect((await download.next()).done).toBe(true);
  socket.terminate();
});

test("sharing off stops the active upload and refuses fresh requests", async () => {
  const { sockets, open } = peers();
  const socket = await open();
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const signal = new AbortController().signal;
  const stream = connection.request({ type: "files.upload", path: "~/sample.bin" }, signal)[Symbol.asyncIterator]();
  const started = socket.sent();
  const pending = stream.next();
  const request = await started;
  if (request.type !== "request") throw new Error("Expected upload");
  const cancel = socket.sent();
  socket.input({ type: "state", enabled: false });
  expect(await cancel).toMatchObject({ type: "cancel", id: request.id });
  expect(await pending).toEqual({ done: false, value: { type: "error", code: "sharing_off" } });
  expect((await stream.next()).done).toBe(true);
  const refused = connection.request({ type: "files.upload", path: "~/sample.bin" }, signal)[Symbol.asyncIterator]();
  expect(await refused.next()).toEqual({ done: false, value: { type: "error", code: "sharing_off" } });
  await refused.return?.();
  socket.terminate();
});

test("commands stream in order with one unacknowledged frame and propagate cancellation", async () => {
  const { sockets, open } = peers();
  const socket = await open(undefined, true);
  const request = { type: "command.run", command: "printf sample", confirm: true, botName: "Sample bot" } as const;
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const abort = new AbortController();
  const commands = connection.request(request, abort.signal)[Symbol.asyncIterator]();
  const sent = socket.sent();
  let next = commands.next();
  const start = await sent;
  if (start.type !== "request") throw new Error("Expected command request");
  expect(start.request).toEqual(request);
  const emitted: UserComputerFromServer[] = [];
  socket.on("sent", (frame) => emitted.push(frame));
  for (const frame of [
    { type: "command.waiting", seq: 0 },
    { type: "command.started", seq: 1, confirmed: true },
    { type: "stdout", seq: 2, chunk: "sample" },
    { type: "stderr", seq: 3, chunk: "sample warning" },
  ]) {
    socket.input({ type: "frame", id: start.id, frame });
    expect(await next).toEqual({ done: false, value: frame });
    expect(emitted).toHaveLength(frame.seq);
    const ack = socket.sent();
    next = commands.next();
    expect(await ack).toEqual({ type: "ack", id: start.id, seq: frame.seq });
  }
  const cancel = socket.sent();
  abort.abort();
  expect(await cancel).toEqual({ type: "cancel", id: start.id });
  expect((await next).done).toBe(true);
  expect(emitted.map(({ type }) => type)).toEqual(["ack", "ack", "ack", "ack", "cancel"]);
  socket.terminate();
});

test("a desktop that only advertises file support receives no command request", async () => {
  const { sockets, open } = peers();
  const socket = await open();
  const connection = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const sent = vi.fn();
  socket.on("sent", sent);
  const commands = connection.request({
    type: "command.run", command: "printf sample", confirm: true, botName: "Sample bot",
  }, new AbortController().signal)[Symbol.asyncIterator]();
  expect(await commands.next()).toEqual({ done: false, value: { type: "error", code: "update_desktop" } });
  expect(sent).not.toHaveBeenCalled();
  socket.terminate();
});

test("desktop parity is negotiated and in-flight searches receive cancel without a retry", async () => {
  const { sockets, open } = peers();
  const old = await open(undefined, true);
  const initial = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const request = { type: "files.search", path: "~", pattern: "sample" } as const;
  const unsupported = initial.request(request, new AbortController().signal)[Symbol.asyncIterator]();
  expect(await unsupported.next()).toMatchObject({ value: { type: "error", code: "update_desktop" } });
  expect((await unsupported.next()).done).toBe(true);

  const socket = await open(computerId, true, true);
  expect(old.terminate).toHaveBeenCalledOnce();
  const current = sockets.get(computerId, persistence.pairUserComputer.mock.lastCall![1].connectionId)!;
  const abort = new AbortController();
  const sent = socket.sent();
  const frame = current.request(request, abort.signal)[Symbol.asyncIterator]().next();
  const message = await sent;
  if (message.type !== "request") throw new Error("Expected search request");
  expect(message.request).toEqual(request);
  const cancel = socket.sent();
  abort.abort();
  expect((await frame).done).toBe(true);
  expect(await cancel).toEqual({ type: "cancel", id: message.id });
  socket.terminate();
});
