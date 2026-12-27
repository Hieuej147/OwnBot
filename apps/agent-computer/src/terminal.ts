import { spawn } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { TERMINAL_MAX_INPUT_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";
import { SANDBOX_WORKSPACE } from "../../../packages/contracts/src/sandbox.ts";
import { closeRetiringViewer, screenSocketHandshake } from "../../../packages/contracts/src/screen-relay.node.ts";
import { COMMAND_ENV, COMMAND_PATH, ensureCommandTemp, shellJail, SYSTEM_PATH, terminalBridges } from "./shell.ts";

// Match the websockify heartbeat in desktop/start.sh.
const HEARTBEAT_MS = 30_000;

/**
 * Sockets of servers the owner's jailed Terminal starts (tmux) live here. The shell jail hides
 * this directory so bot commands cannot connect to those servers.
 */
export const TERMINAL_RUN_DIRECTORY = "/run/ownbot-terminal";

/** Created at startup, before any command runs, so every jailed command hides it. */
export function ensureTerminalRunDirectory(directory = TERMINAL_RUN_DIRECTORY, uid = process.getuid?.()): void {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw new Error("Terminal run directory is invalid");
}

export function isTerminalUser(uid = process.getuid?.(), gid = process.getgid?.()): boolean {
  return uid === 1000 && gid === 1000;
}

function frame(opcode: number, bytes: Buffer): Buffer {
  if (bytes.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, bytes.length]), bytes]);
  const header = Buffer.from([0x80 | opcode, 126, 0, 0]);
  header.writeUInt16BE(bytes.length, 2);
  return Buffer.concat([header, bytes]);
}

type TerminalFrame = { final: boolean; opcode: number; payload: Buffer; consumed: number };

function readFrame(bytes: Buffer): TerminalFrame | null {
  if (bytes.length < 2) return null;
  const first = bytes[0]!;
  const second = bytes[1]!;
  const opcode = first & 15;
  const final = Boolean(first & 0x80);
  let size = second & 127;
  if (first & 0x70 || !(second & 0x80) || ![0, 2, 8, 9, 10].includes(opcode) ||
      (opcode >= 8 && (!final || size > 125)) || size === 127) throw new Error("Invalid terminal frame");
  const offset = size === 126 ? 4 : 2;
  if (bytes.length < offset + 4) return null;
  if (size === 126) size = bytes.readUInt16BE(2);
  if (size > TERMINAL_MAX_INPUT_BYTES + 1) throw new Error("Terminal frame too large");
  const consumed = offset + 4 + size;
  if (bytes.length < consumed) return null;
  const payload = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) payload[i] = bytes[offset + 4 + i]! ^ bytes[offset + i % 4]!;
  return { final, opcode, payload, consumed };
}

/** One binary channel to an unprivileged PTY. Messages can carry input or a window size only. */
export async function serveTerminal(request: IncomingMessage, socket: Duplex, head: Buffer, cwd: string = SANDBOX_WORKSPACE, retirement?: AbortSignal): Promise<void> {
  socket.on("error", () => socket.destroy());
  // Upgraded HTTP sockets allow half-open; a browser that leaves must end the shell too.
  socket.once("end", () => socket.destroy());
  const handshake = screenSocketHandshake(request);
  if (!handshake || !isTerminalUser()) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
    return;
  }
  ensureCommandTemp();
  // The owner's shell gets the same jail as bot commands, plus its own tmux sockets, so nothing it
  // starts (a tmux or notebook server) can run a bot's code with more access than the bot has.
  const launcher = shellJail(["--terminal"]);
  const child = spawn("/usr/bin/python3", ["-I", fileURLToPath(new URL("./terminal-pty.py", import.meta.url)), COMMAND_PATH, ...launcher], {
    cwd, env: { ...COMMAND_ENV, PATH: SYSTEM_PATH, TERM: "xterm-256color", TMUX_TMPDIR: TERMINAL_RUN_DIRECTORY }, stdio: ["pipe", "pipe", "ignore"],
  });
  if (child.pid !== undefined) terminalBridges.add(child.pid);
  const cleanupBridge = () => {
    if (child.pid !== undefined) terminalBridges.delete(child.pid);
  };
  child.once("exit", cleanupBridge);
  child.once("close", cleanupBridge);
  // The shell has ended once the bridge closes its output. The bridge itself stays registered
  // until it exits: it outlives the shell while daemons the Terminal started (tmux) still run.
  const finished = new Promise<void>((resolve) => {
    const end = () => {
      if (!socket.destroyed && !socket.writableEnded) socket.end(frame(8, Buffer.from([0x03, 0xe8])));
      resolve();
    };
    child.stdout.once("close", end);
    child.once("close", end);
  });
  child.on("error", () => {
    cleanupBridge();
    socket.destroy();
  });
  child.stdin.on("error", () => socket.destroy());
  child.stdout.on("error", () => socket.destroy());
  let upgraded = false;
  const retire = () => {
    if (upgraded) closeRetiringViewer(socket);
    else socket.destroy();
  };
  retirement?.addEventListener("abort", retire, { once: true });
  socket.once("close", () => {
    retirement?.removeEventListener("abort", retire);
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill("SIGTERM");
  });

  let pending = Buffer.alloc(0);
  let message: Buffer | null = null;
  const receive = (data: Buffer) => {
    if (retirement?.aborted) return;
    try {
      pending = Buffer.concat([pending, data]);
      while (pending.length) {
        const next = readFrame(pending);
        if (!next) break;
        pending = pending.subarray(next.consumed);
        if (next.opcode === 8) {
          socket.end(frame(8, Buffer.from([0x03, 0xe8])));
          child.kill("SIGTERM");
          return;
        }
        if (next.opcode === 9) socket.write(frame(10, next.payload));
        if (next.opcode >= 8) continue;
        if ((next.opcode === 0) !== (message !== null)) throw new Error("Invalid terminal continuation");
        const payload = message ? Buffer.concat([message, next.payload]) : next.payload;
        if (payload.length > TERMINAL_MAX_INPUT_BYTES + 1) throw new Error("Terminal message too large");
        message = next.final ? null : payload;
        if (!next.final) continue;
        if (!(payload[0] === 0 || (payload[0] === 1 && payload.length === 5))) throw new Error("Invalid terminal message");
        const size = Buffer.alloc(2);
        size.writeUInt16BE(payload.length);
        if (!child.stdin.write(Buffer.concat([size, payload]))) {
          socket.pause();
          return;
        }
      }
    } catch {
      socket.destroy();
    }
  };
  child.stdin.on("drain", () => {
    socket.resume();
    receive(Buffer.alloc(0));
  });
  child.stdout.on("data", (data: Buffer) => {
    if (socket.destroyed || socket.writableEnded) return;
    // Node pipe chunks can be 64 KiB, one byte larger than a 16-bit WebSocket length.
    for (let offset = 0; offset < data.length; offset += 16_384) {
      if (!socket.write(frame(2, data.subarray(offset, offset + 16_384)))) child.stdout.pause();
    }
  });
  socket.on("drain", () => child.stdout.resume());
  child.once("spawn", () => {
    if (socket.destroyed) return;
    upgraded = true;
    socket.write(handshake.response);
    const ping = frame(9, Buffer.alloc(0));
    const heartbeat = setInterval(() => {
      if (!socket.destroyed && !socket.writableEnded && !socket.writableNeedDrain) socket.write(ping);
    }, HEARTBEAT_MS);
    heartbeat.unref();
    const stopHeartbeat = () => clearInterval(heartbeat);
    socket.once("close", stopHeartbeat);
    socket.once("finish", stopHeartbeat);
    if (head.length) receive(head);
    socket.on("data", receive);
  });
  await finished;
}
