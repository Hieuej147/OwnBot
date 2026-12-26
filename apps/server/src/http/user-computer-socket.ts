import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import {
  needsDesktopParity, USER_COMPUTER_SCREEN_MAX_BYTES, USER_COMPUTER_CONNECT_PATH, USER_COMPUTER_COMMAND_OUTPUT_BYTES, USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerToServerSchema,
  isUserComputerWindowRequest, usesUserComputerScreenControl, type UserComputerFrame, type UserComputerFromServer,
} from "@ownbot/contracts";
import {
  clearUserComputerPresence, pairUserComputer, refreshUserComputerPresence, sendOnCurrentUserComputer, setUserComputerState,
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

export function createComputerSockets(db: Db, now = () => performance.now(), forwardOrigin?: string) {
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
    let files = false;
    let commands = false;
    let parity = false;
    let screen = false;
    let windows = false;
    let uiTree = false;
    let operation = Promise.resolve();
    let queued = 0;
    let lastPong = now();
    let nextPing = lastPong + PING_MS;
    let pingToken: Buffer | undefined;
    const pending = new Map<string, {
      receive(frame: UserComputerFrame): void;
      stop(code: "offline" | "sharing_off"): void;
    }>();

    function send(message: UserComputerFromServer) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    }

    function settlePending(code: "offline" | "sharing_off") {
      for (const operation of pending.values()) operation.stop(code);
    }

    function dispose() {
      if (!active) return;
      active = false;
      all.delete(peer);
      if (id && connected.get(id) === peer) connected.delete(id);
      settlePending("offline");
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
      async * request(request, signal, input, forwarded) {
        const screenEnd = request.type === "screen.end" && screen;
        if (!peer.enabled || pending.size >= (screen && !screenEnd ? 31 : 32)) {
          if (screenEnd && peer.enabled) peer.close();
          yield { type: "error", code: peer.enabled || !active ? "offline" : "sharing_off" };
          return;
        }
        if (signal.aborted) return;
        if (isUserComputerWindowRequest(request) ? !screen || !windows
          : request.type === "screen.ui_tree" || (request.type === "screen.input" &&
            (request.action.kind === "click_element" || request.action.kind === "set_value")) ? !screen || !uiTree
          : request.type.startsWith("screen.") ? !screen : (needsDesktopParity(request) && !parity) ||
            (request.type.startsWith("command.") ? !commands : request.type !== "ping" && !files)) {
          yield { type: "error", code: "update_desktop" };
          return;
        }
        const requestId = forwarded?.requestId ?? randomUUID();
        if (pending.has(requestId)) {
          yield { type: "error", code: "offline" };
          return;
        }
        const stopped = new AbortController();
        const lifetime = AbortSignal.any([signal, stopped.signal]);
        let completed = false;
        let sent = false;
        let waiter: ((frame: UserComputerFrame | undefined) => void) | undefined;
        let waitingTimer: ReturnType<typeof setTimeout> | undefined;
        // A listener may change this after the request starts, so keep the wider type.
        let stopCode = "offline" as "offline" | "sharing_off";
        pending.set(requestId, {
          receive(frame) {
            if (lifetime.aborted) return;
            if (frame.type === "working" && request.type !== "ping") {
              waitingTimer?.refresh();
              return;
            }
            if (!waiter) {
              // An unsolicited frame would defeat the one-chunk window.
              peer.close();
              return;
            }
            waiter(frame);
            waiter = undefined;
          },
          stop(code) {
            stopCode = code;
            stopped.abort();
          },
        });
        function exchange(message: UserComputerFromServer): Promise<UserComputerFrame | undefined> {
          if (signal.aborted) return Promise.resolve(undefined);
          if (stopped.signal.aborted) return Promise.resolve({ type: "error", code: stopCode });
          return new Promise((resolve) => {
            // A first capture on a multi-monitor desktop can include local approval and two portal dialogs.
            const timeout = request.type === "screen.capture" && message.type === "request" ? 255_000 : REQUEST_TIMEOUT_MS;
            waitingTimer = setTimeout(() => finish({ type: "error", code: "timeout" }), timeout);
            const abort = () => finish(signal.aborted ? undefined : { type: "error", code: stopCode });
            const finish = (frame: UserComputerFrame | undefined) => {
              clearTimeout(waitingTimer);
              waitingTimer = undefined;
              lifetime.removeEventListener("abort", abort);
              waiter = undefined;
              resolve(frame);
            };
            waiter = finish;
            lifetime.addEventListener("abort", abort, { once: true });
            send(message);
          });
        }
        const onAbort = () => {
          if (sent) send({ type: "cancel", id: requestId });
          if (screenEnd && !completed) peer.close();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          let reply: Promise<UserComputerFrame | undefined> | undefined;
          await sendOnCurrentUserComputer(db, socket, () => {
            if (lifetime.aborted || !peer.enabled || ws.readyState !== WebSocket.OPEN ||
              (forwarded && Date.now() >= forwarded.deadline)) return;
            sent = true;
            reply = exchange({ type: "request", id: requestId, request });
          });
          if (!reply) {
            if (!signal.aborted) yield { type: "error", code: "offline" };
            return;
          }
          let frame = await reply;
          if (request.type === "command.run") {
            let seq = 0;
            let started = false;
            let waiting = false;
            let bytes = 0;
            while (frame && !lifetime.aborted) {
              if (frame.type === "command.waiting" && request.confirm && !waiting && !started) {
                waiting = true;
              } else if (frame.type === "command.started" && !started && waiting === request.confirm && frame.confirmed === request.confirm) {
                started = true;
              } else if (started && (frame.type === "stdout" || frame.type === "stderr")) {
                bytes += Buffer.byteLength(frame.chunk);
                if (bytes > USER_COMPUTER_COMMAND_OUTPUT_BYTES) break;
              } else {
                if (frame.type === "error" || frame.type === "cancelled" ||
                    (frame.type === "denied" && waiting && !started) || (frame.type === "exit" && started && !request.background) ||
                    (frame.type === "command.background" && started && request.background)) {
                  completed = frame.type !== "error" || frame.code !== "timeout";
                  yield frame;
                  return;
                }
                break;
              }
              if (frame.seq !== seq) break;
              yield frame;
              frame = await exchange({ type: "ack", id: requestId, seq: seq++ });
            }
            if (!lifetime.aborted) yield { type: "error", code: "invalid_data" };
            else if (!signal.aborted) yield stopCode === "sharing_off" ? { type: "cancelled" } : { type: "error", code: stopCode };
            return;
          }
          if (request.type === "screen.capture") {
            let seq = 0;
            let bytes = 0;
            while (frame?.type === "screen.image.chunk" && !lifetime.aborted) {
              bytes += Buffer.from(frame.chunk, "base64").length;
              if (frame.seq !== seq || bytes > USER_COMPUTER_SCREEN_MAX_BYTES) break;
              yield frame;
              frame = await exchange({ type: "ack", id: requestId, seq: seq++ });
            }
            if (frame?.type === "screen.image" && frame.bytes === bytes && !lifetime.aborted) {
              completed = true;
              yield frame;
              return;
            }
          } else if (usesUserComputerScreenControl(request)) {
            let seq = 0;
            let state: "waiting" | "active" | undefined;
            while (frame?.type === "screen.session" && !lifetime.aborted) {
              if (frame.state === "ended") {
                completed = true;
                yield frame;
                return;
              }
              if (frame.state === "waiting"
                ? state !== undefined || !request.confirm || frame.opened
                : state === "active" || (frame.opened && request.confirm && state !== "waiting")) break;
              state = frame.state;
              yield frame;
              frame = await exchange({ type: "ack", id: requestId, seq: seq++ });
            }
            if (frame?.type === request.type && (state !== "active" ||
              (frame.type === "windows.activate" && request.type === "windows.activate" && frame.id !== request.id))) {
              frame = undefined;
            }
          } else if (request.type === "files.upload") {
            let seq = 0;
            while (frame?.type === "data" && !lifetime.aborted) {
              if (frame.seq !== seq) break;
              yield frame;
              frame = await exchange({ type: "ack", id: requestId, seq: seq++ });
            }
          } else if (request.type === "files.download" && frame?.type === "ready" && input) {
            let seq = 0;
            for await (const part of input(lifetime)) {
              if (lifetime.aborted) break;
              if (part.type === "end") {
                frame = await exchange({ ...part, id: requestId });
                break;
              }
              if (part.seq !== seq) break;
              frame = await exchange({ ...part, id: requestId });
              if (frame?.type !== "ack" || frame.seq !== seq++) break;
            }
          }

          if (signal.aborted) return;
          if (stopped.signal.aborted) frame = { type: "error", code: stopCode };
          const expected = request.type === "files.upload" || request.type === "files.download" ? "done"
            : (request.type === "screen.end" || request.type === "screen.watch") ? "screen.session" : request.type;
          if ((frame?.type === expected && (frame.type !== "screen.session" || frame.state === "ended")) || frame?.type === "error") {
            completed = frame.type !== "error" || frame.code !== "timeout";
            yield frame;
          } else {
            yield { type: "error", code: "invalid_data" };
          }
        } catch (error) {
          if (signal.aborted) return;
          if (!stopped.signal.aborted) throw error;
          yield { type: "error", code: stopCode };
        } finally {
          pending.delete(requestId);
          signal.removeEventListener("abort", onAbort);
          if (sent && !completed && !signal.aborted) send({ type: "cancel", id: requestId });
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
        pending.get(message.id)?.receive(message.frame);
        return;
      }
      if (queued >= 2) return peer.close();
      queued++;
      if (message.type === "state" && !message.enabled) {
        enabled = false;
        for (const requestId of pending.keys()) send({ type: "cancel", id: requestId });
        settlePending("sharing_off");
      }
      operation = operation.then(async () => {
        if (!id && message.type === "hello") {
          if (!active) return;
          const previous = registering.get(identity.deviceId) ?? Promise.resolve();
          const registration = previous.then(async () => {
            if (!active) return;
            id = await pairUserComputer(db, socket, message, forwardOrigin);
            if (!id || !active) return;
            if (!await refreshUserComputerPresence(db, socket)) {
              peer.close("device_revoked");
              return;
            }
            if (!active) return;
            enabled = message.enabled;
            files = message.files === true;
            commands = message.commands === true;
            parity = message.parity === true;
            screen = message.screen === true;
            windows = message.windows === true;
            uiTree = message.uiTree === true;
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
