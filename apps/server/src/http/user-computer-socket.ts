import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import {
  USER_COMPUTER_CONNECT_PATH, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerToServerSchema,
  type UserComputerFrame, type UserComputerFromServer, type UserComputerRequest,
} from "@ownbot/contracts";
import {
  clearUserComputerPresence, pairUserComputer, refreshUserComputerPresence, setUserComputerState,
  getUserRole, recordDeviceUse, type Db,
} from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { WebSocket, WebSocketServer } from "ws";
import { deviceKeysEnabled, findAuthorizedDevice, type AppAuth } from "../auth/app-auth.ts";
import type { ComputerConnection } from "../services/user-computers.ts";

const PING_MS = 20_000;
const PONG_TIMEOUT_MS = 70_000;
const HELLO_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
type Device = { userId: string; deviceId: string };
type RevocationReason = "removed" | "device_revoked";

export async function authenticateComputerUpgrade(
  headers: IncomingMessage["headers"], publicOrigin: string | undefined,
  resolve: (authorization: string) => Promise<Device | undefined>,
) {
  if (headers.cookie !== undefined || typeof headers.authorization !== "string") return;
  if (headers.origin !== undefined && headers.origin !== publicOrigin) return;
  return resolve(headers.authorization);
}

export function computerUpgradeAuth(db: Db, auth: AppAuth, publicUrl?: string) {
  const enabled = deviceKeysEnabled(auth, publicUrl);
  return async (authorization: string) => {
    if (!enabled) return;
    const device = await findAuthorizedDevice(db, authorization);
    if (!device || !await getUserRole(db, device.id)) return;
    await recordDeviceUse(db, device.id, device.deviceId, device.lastUsedAt);
    return { userId: device.id, deviceId: device.deviceId };
  };
}

export function createComputerSockets(db: Db, now = () => performance.now()) {
  const instanceId = randomUUID();
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: USER_COMPUTER_MAX_MESSAGE_BYTES });
  const connected = new Map<string, Peer>();
  const all = new Set<Peer>();
  const registering = new Map<string, Promise<void>>();
  let stopping = false;
  type Peer = ComputerConnection & { identity: Device; connectionId: string; tick(): void; close(reason?: RevocationReason): void };
  const report = () => logEvent({ event: "server.user_computer_socket_failed" });

  function accept(ws: WebSocket, identity: Device) {
    const socket = { ...identity, apiInstanceId: instanceId, connectionId: randomUUID() };
    let id: string | undefined;
    let active = true;
    let enabled = false;
    let operation = Promise.resolve();
    let queued = 0;
    let lastPong = now();
    let nextPing = lastPong + PING_MS;
    let pingToken: Buffer | undefined;
    const pending = new Map<string, (frame: UserComputerFrame) => void>();

    function send(message: UserComputerFromServer) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    }

    function settlePending() {
      for (const finish of pending.values()) finish({ type: "error", code: "offline" });
    }

    function dispose() {
      if (!active) return;
      active = false;
      all.delete(peer);
      if (id && connected.get(id) === peer) connected.delete(id);
      settlePending();
      void operation.then(async () => { if (id) await clearUserComputerPresence(db, socket); }).catch(report);
    }

    const peer: Peer = {
      identity, connectionId: socket.connectionId,
      get enabled() { return active && enabled; },
      close(reason) {
        if (!active) return;
        dispose();
        if (reason && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "revoked", reason } satisfies UserComputerFromServer));
          ws.close(4401, reason);
          const timer = setTimeout(() => ws.terminate(), 500);
          timer.unref();
          ws.once("close", () => clearTimeout(timer));
        } else {
          ws.terminate();
        }
      },
      tick() {
        const time = now();
        if ((!id && time - lastPong >= HELLO_TIMEOUT_MS) || time - lastPong >= PONG_TIMEOUT_MS) {
          peer.close();
        } else if (time >= nextPing) {
          nextPing = time + PING_MS;
          if (ws.readyState === WebSocket.OPEN) {
            pingToken = Buffer.from(randomUUID());
            ws.ping(pingToken);
          }
        }
      },
      async * request(request, signal) {
        if (!peer.enabled || pending.size >= 32) {
          yield { type: "error", code: "offline" };
          return;
        }
        if (signal.aborted) return;
        const requestId = randomUUID();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort: (() => void) | undefined;
        let completed = false;
        try {
          const frame = await new Promise<UserComputerFrame | undefined>((resolve) => {
            abort = () => resolve(undefined);
            signal.addEventListener("abort", abort, { once: true });
            pending.set(requestId, (received) => { completed = true; resolve(received); });
            timer = setTimeout(() => resolve({ type: "error", code: "timeout" }), REQUEST_TIMEOUT_MS);
            send({ type: "request", id: requestId, request });
          });
          if (frame && !signal.aborted) yield frame;
        } finally {
          pending.delete(requestId);
          if (timer) clearTimeout(timer);
          if (abort) signal.removeEventListener("abort", abort);
          if (!completed) send({ type: "cancel", id: requestId });
        }
      },
    };
    all.add(peer);
    ws.on("pong", (data) => {
      if (!id || !active || !pingToken?.equals(data)) return;
      pingToken = undefined;
      lastPong = now();
      void refreshUserComputerPresence(db, socket).then((valid) => {
        if (!valid) peer.close();
      }).catch(() => peer.close());
    });
    ws.once("close", dispose);
    ws.on("error", dispose);
    ws.on("message", (data, binary) => {
      if (!active) return;
      let json: unknown;
      try {
        if (!binary && Buffer.isBuffer(data)) json = JSON.parse(data.toString("utf8"));
      } catch {
        // The schema refusal below handles malformed JSON.
      }
      const input = UserComputerToServerSchema.safeParse(json);
      if (!input.success) return peer.close();
      const message = input.data;
      if (id && message.type === "frame") {
        pending.get(message.id)?.(message.frame);
        return;
      }
      if (queued >= 2) return peer.close();
      queued++;
      if (message.type === "state" && !message.enabled) enabled = false;
      operation = operation.then(async () => {
        if (!id && message.type === "hello") {
          if (!active) return;
          const previous = registering.get(identity.deviceId) ?? Promise.resolve();
          const registration = previous.then(async () => {
            if (!active) return;
            id = await pairUserComputer(db, socket, message);
            if (!id || !active) return;
            if (!await refreshUserComputerPresence(db, socket)) {
              peer.close("device_revoked");
              return;
            }
            if (!active) return;
            enabled = message.enabled;
            const prior = connected.get(id);
            connected.set(id, peer);
            prior?.close();
            send({ type: "hello-ack", computerId: id });
          });
          const completed = registration.catch(() => undefined);
          registering.set(identity.deviceId, completed);
          try {
            await registration;
          } finally {
            if (registering.get(identity.deviceId) === completed) registering.delete(identity.deviceId);
          }
          if (!id) {
            if (active) {
              dispose();
              ws.close(4404, "not_found");
              const timer = setTimeout(() => ws.terminate(), 500);
              timer.unref();
              ws.once("close", () => clearTimeout(timer));
            }
            return;
          }
        } else if (id && message.type === "state") {
          enabled = message.enabled;
          if (!enabled) {
            for (const requestId of pending.keys()) send({ type: "cancel", id: requestId });
            settlePending();
          }
          if (!await setUserComputerState(db, socket, enabled)) peer.close();
        } else {
          peer.close();
        }
      }).catch(() => { report(); peer.close(); }).finally(() => { queued--; });
    });
  }

  function tick() {
    for (const peer of all) peer.tick();
  }

  return {
    instanceId,
    get(id: string, connectionId: string) {
      const peer = connected.get(id);
      return peer?.connectionId === connectionId ? peer : undefined;
    },
    revoke(userId: string, deviceId: string, reason: RevocationReason) {
      for (const peer of all) {
        if (peer.identity.userId === userId && peer.identity.deviceId === deviceId) peer.close(reason);
      }
    },
    accept,
    tick,
    attach(server: Server, publicOrigin: string | undefined, authenticate: (authorization: string) => Promise<Device | undefined>) {
      const timer = setInterval(tick, 1_000);
      timer.unref();
      function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
        socket.on("error", () => socket.destroy());
        function refuse(status: string) {
          if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        }
        if (req.url !== USER_COMPUTER_CONNECT_PATH) return refuse("404 Not Found");
        const admission = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
        admission.unref();
        void authenticateComputerUpgrade(req.headers, publicOrigin, authenticate).then((device) => {
          if (stopping || !device) return refuse("401 Unauthorized");
          if (!socket.destroyed) webSockets.handleUpgrade(req, socket, head, (ws) => accept(ws, device));
        }).catch(() => { report(); refuse("503 Service Unavailable"); }).finally(() => clearTimeout(admission));
      }
      server.on("upgrade", upgrade);
      return () => {
        stopping = true;
        server.off("upgrade", upgrade);
        clearInterval(timer);
        for (const peer of all) peer.close();
        webSockets.close();
      };
    },
  };
}
