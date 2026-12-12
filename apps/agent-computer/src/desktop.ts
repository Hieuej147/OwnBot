import { get, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { DESKTOP_SOCKET, desktopKey } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import type { ScreenMode } from "../../../packages/contracts/src/sandbox-screen.ts";
import { DESKTOP_RESPONSE_LIMIT, DESKTOP_TIMEOUT_MS, DesktopResultSchema, type DesktopEnvelope, type DesktopResult } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { CaptureReplySchema, TeachProtectedInputResultSchema, type CaptureCommand, type CaptureReply, type DesktopTeachInput } from "../../../packages/contracts/src/teach-task.ts";
import { desktopMonitorLine, type BrowserExit } from "./desktop-diagnostics.ts";

const MONITOR_LINE_LIMIT = 16 * 1024;

export function desktopRequest(token: string, path: string, envelope: DesktopEnvelope, signal: AbortSignal): Promise<DesktopResult> {
  return brokerRequest(token, path, envelope, DesktopResultSchema.parse, signal);
}

export function teachingRequest(token: string, command: CaptureCommand): Promise<CaptureReply> {
  return brokerRequest(token, "/teach", command, CaptureReplySchema.parse);
}

export function protectedTeachingRequest(token: string, input: DesktopTeachInput, signal: AbortSignal) {
  return brokerRequest(token, "/teach/protected-input", input, TeachProtectedInputResultSchema.parse, signal);
}

export function requestDesktopScreenshot(token: string, signal: AbortSignal) {
  return new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const req = request({ socketPath: DESKTOP_SOCKET, method: "POST", path: "/screenshot", signal,
      headers: { authorization: `Bearer ${desktopKey(token)}` },
    }, resolve);
    req.on("error", reject);
    req.end();
  });
}

function brokerRequest<Result>(token: string, path: string, input: object, parse: (value: unknown) => Result, signal?: AbortSignal): Promise<Result> {
  const body = JSON.stringify(input);
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(DESKTOP_TIMEOUT_MS + 3_000);
    const req = request({ socketPath: DESKTOP_SOCKET, method: "POST", path,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: {
        authorization: `Bearer ${desktopKey(token)}`, "content-type": "application/json", "content-length": Buffer.byteLength(body),
      } }, async (response) => {
      try {
        if (response.statusCode !== 200) throw new Error("Desktop request refused");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > DESKTOP_RESPONSE_LIMIT) throw new Error("Desktop response exceeded the limit");
          chunks.push(chunk);
        }
        resolve(parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Authenticate to the supervisor-started desktop and keep a connection to its lifetime. */
export async function connectDesktop(token: string, onExit: () => void, onBrowserExit: (exit: BrowserExit) => void): Promise<Record<ScreenMode, string>> {
  const authorization = `Bearer ${desktopKey(token)}`;
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    try {
      return await new Promise((resolve, reject) => {
        const request = get({ socketPath: DESKTOP_SOCKET, path: "/ready", headers: { authorization } }, (response) => {
          if (response.statusCode !== 200) {
            response.destroy();
            reject(new Error("Desktop authentication failed"));
            return;
          }
          request.setTimeout(0);
          let ready = false;
          let line = "";
          response.once("close", () => {
            clearTimeout(startupTimeout);
            if (ready) onExit();
            else reject(new Error("Desktop closed during startup"));
          });
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            line += chunk;
            try {
              let end: number;
              while ((end = line.indexOf("\n")) >= 0) {
                if (end > MONITOR_LINE_LIMIT) throw new Error("Desktop monitor line exceeded the limit");
                const message = desktopMonitorLine.parse(JSON.parse(line.slice(0, end)));
                line = line.slice(end + 1);
                if ("browserExit" in message) onBrowserExit(message.browserExit);
                else if (!ready) {
                  ready = true;
                  clearTimeout(startupTimeout);
                  resolve(message);
                }
              }
              if (line.length > MONITOR_LINE_LIMIT) throw new Error("Desktop monitor line exceeded the limit");
            } catch (error) {
              response.destroy();
              reject(error);
            }
          });
        });
        const startupTimeout = setTimeout(() => request.destroy(new Error("Desktop did not become ready")), deadline - Date.now());
        request.setTimeout(2_000, () => request.destroy(new Error("Desktop did not answer")));
        request.once("close", () => clearTimeout(startupTimeout));
        request.on("error", reject);
      });
    } catch {
      await delay(150);
    }
  }
  throw new Error("Desktop did not become ready");
}
