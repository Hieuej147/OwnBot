import { dirname } from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { createServer, request, type ClientRequest, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  DESKTOP_MAX_DOWNLOADS, DESKTOP_MAX_UPLOAD_FILES, desktopDocumentPath, workspaceUploadPath, type DesktopEnvelope, type DesktopOperation,
} from "../../../packages/contracts/src/sandbox-desktop.ts";
import { workspaceFreeBytes, workspaceReserveBytes } from "./workspace.ts";
import { sameSecret } from "./authority.ts";
import type { Workspace } from "./workspace.ts";

function documentTransfers(operation: DesktopOperation) {
  return operation.command === "actions" ? operation.actions.flatMap((action, index) => {
    const path = action.kind === "open_app" ? desktopDocumentPath(action) : undefined;
    return path === undefined ? [] : [[`/${index}/0`, path] as const];
  }) : [];
}

function browserTransferEnabled(operation: DesktopOperation) {
  return operation.command === "navigate" || (operation.command === "act" && operation.actions.some(({ kind }) => kind !== "fill_secret"));
}

function workspaceTransferEnabled(operation: DesktopOperation) {
  return browserTransferEnabled(operation) || documentTransfers(operation).length > 0;
}

// The abstract socket disappears on close. A separate, operation-bound credential authenticates
// requests because local processes may be able to list the socket's address.
function address(key: string, envelope: DesktopEnvelope) {
  return `\0ownbot-file-${createHmac("sha256", key).update("listen:").update(envelope.signature).digest("hex")}`;
}

const authorization = (key: string, envelope: DesktopEnvelope) =>
  `Bearer ${createHmac("sha256", key).update("transfer:").update(envelope.signature).digest("hex")}`;
const downloadName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function createBrowserWorkspaceServer(workspace: Workspace, key: string, envelope: DesktopEnvelope, lifetime: AbortSignal) {
  const { operation, authority } = envelope;
  const maxBytes = envelope.fileMaxBytes ?? Number.MAX_SAFE_INTEGER;
  const permitted = new Map<string, string>(operation.command === "act" ? operation.actions.flatMap((action, index) => action.kind === "upload"
    ? action.paths.map((path, file) => [`/${index}/${file}`, workspaceUploadPath(path)] as const) : []) : documentTransfers(operation));
  const allowDownloads = browserTransferEnabled(operation);
  let downloadCount = 0;
  const credential = authorization(key, envelope);
  return createServer({ maxHeaderSize: 2048, headersTimeout: 2_000 }, async (req, res) => {
    if (!sameSecret(req.headers.authorization ?? "", credential)) { res.writeHead(401).end(); return; }
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const transfer = AbortSignal.any([lifetime, disconnected.signal]);
    try {
      transfer.throwIfAborted();
      const path = permitted.get(req.url ?? "");
      if (req.method === "GET" && path !== undefined) {
        permitted.delete(req.url!);
        const { size, stream } = workspace.download(path, maxBytes);
        res.writeHead(200, { "content-length": size });
        if (stream) await pipeline(stream, res, { signal: transfer });
        else res.end();
        return;
      }
      const name = req.url?.slice(1) ?? "";
      const length = req.headers["content-length"];
      const size = length === undefined ? NaN : Number(length);
      if (allowDownloads && req.method === "PUT" && downloadName.test(name) && downloadCount < DESKTOP_MAX_DOWNLOADS &&
          Number.isSafeInteger(size) && size >= 0 && size <= maxBytes) {
        downloadCount += 1;
        const output = `browser-${randomUUID()}-${name}`;
        await workspace.writeRaw(output, req.iterator({ destroyOnReturn: false }), size, transfer, {
          createAttachmentFolders: false, expiresAt: authority.expiresAt,
        });
        res.writeHead(200, { "content-type": "text/plain" }).end(output);
        return;
      }
      res.writeHead(404).end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(409).end();
    }
  });
}

export async function withBrowserWorkspace<T>(
  workspace: Workspace, key: string, envelope: DesktopEnvelope, signal: AbortSignal, execute: () => Promise<T>,
): Promise<T> {
  if (!workspaceTransferEnabled(envelope.operation)) return execute();
  signal.throwIfAborted();
  const local = new AbortController();
  const lifetime = AbortSignal.any([signal, local.signal]);
  const server = createBrowserWorkspaceServer(workspace, key, envelope, lifetime);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address(key, envelope), resolve);
    });
    lifetime.throwIfAborted();
    return await execute();
  } finally {
    local.abort();
    server.close();
    server.closeAllConnections();
  }
}

export function browserWorkspace(key: string, envelope: DesktopEnvelope) {
  if (!workspaceTransferEnabled(envelope.operation)) return undefined;
  const socketPath = address(key, envelope);
  const credential = authorization(key, envelope);
  const exchange = (method: string, path: string, signal: AbortSignal, send: (req: ClientRequest) => void, size?: number) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ socketPath, method, path, signal, agent: false,
        headers: { authorization: credential, ...(size === undefined ? {} : { "content-length": size }) },
      }, (res) => {
        if (res.statusCode === 200) resolve(res);
        else { res.resume(); reject(new Error("Workspace transfer refused")); }
      });
      req.once("error", reject);
      send(req);
    });
  return {
    ...(envelope.fileMaxBytes === undefined ? {} : { maxBytes: envelope.fileMaxBytes }),
    async upload(index: number, file: number, destination: string, signal: AbortSignal) {
      if (file >= DESKTOP_MAX_UPLOAD_FILES) throw new Error("Workspace transfer refused");
      const res = await exchange("GET", `/${index}/${file}`, signal, (req) => req.end());
      const reserve = workspaceReserveBytes();
      const size = Number(res.headers["content-length"]);
      const directory = dirname(destination);
      if (!Number.isSafeInteger(size) || size < 0 || workspaceFreeBytes(directory) < reserve + size) {
        res.destroy();
        throw new Error("Insufficient storage space for the desktop transfer.");
      }
      // The desktop stages its own copy before opening or attaching the file.
      await pipeline(res, async function* (chunks) {
        for await (const chunk of chunks) {
          if (workspaceFreeBytes(directory) < reserve + chunk.length) throw new Error("Insufficient storage space for the desktop transfer.");
          yield chunk;
        }
      }, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
    },
    async download(source: string, name: string, size: number, signal: AbortSignal) {
      const res = await exchange("PUT", `/${name}`, signal, (req) => {
        void pipeline(createReadStream(source), req, { signal }).catch(() => req.destroy());
      }, size);
      res.setEncoding("utf8");
      let output = "";
      for await (const chunk of res) {
        output += chunk;
        if (output.length > 200) throw new Error("Workspace transfer refused");
      }
      if (!/^browser-[0-9a-f-]{36}-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(output)) throw new Error("Workspace transfer refused");
      return output;
    },
  };
}

export type BrowserWorkspace = NonNullable<ReturnType<typeof browserWorkspace>>;
