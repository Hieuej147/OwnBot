import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Duplex } from "node:stream";
import {
  type ComputerError,
  type ComputerHealth,
  AGENT_STDIO_PROTOCOL,
  AGENT_STDIO_RENEWAL_HEADER,
  AGENT_STDIO_PLAN_USAGE_HEADER,
  COMPUTER_SESSIONS_HEADER,
  CommandJobControlSchema,
  CommandJobStartSchema,
  ExecRequestSchema,
  FileTransferRenewalSchema,
  ListRequestSchema,
  ReadRequestSchema,
  ReadRawRequestSchema,
  RuntimeActivitySchema,
  SANDBOX_BODY_MAX_BYTES,
  type SandboxAuthority,
  VerifyNativePathRequestSchema,
  VisualMediaRequestSchema,
  WriteRequestSchema,
  WriteRawRequestSchema,
  WORKSPACE_OPERATION_TIMEOUT_MS,
} from "../../../packages/contracts/src/sandbox.ts";
import { fileTransferIdle } from "../../../packages/contracts/src/artifacts.ts";
import type { z } from "zod";
import { sameSecret } from "./authority.ts";
import { createSessionRegistry } from "./session-registry.ts";
import { type AgentProfile, serveAgentStdio } from "./agent-stdio.ts";
import { createShellJobs, runCommand, strayProcesses } from "./shell.ts";
import { createScreenControl } from "./screen-control.ts";
import { computerScreenAsset, computerScreenSocket } from "./screen.ts";
import { SCREEN_TTL_MS, type ScreenMode } from "../../../packages/contracts/src/sandbox-screen.ts";
import { COMPUTER_RETIRING } from "../../../packages/contracts/src/screen-relay.node.ts";
import { OWNER_UPLOAD_SIZE_HEADER, OwnerFilePathSchema, OwnerUploadPathSchema, SCREENSHOT_MAX_BYTES, ownerUploadSize } from "../../../packages/contracts/src/sandbox-owner.ts";
import { DESKTOP_BODY_LIMIT, DESKTOP_ROUTES, DesktopEnvelopeSchema, desktopRoute } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { desktopRequest, protectedTeachingRequest, requestDesktopScreenshot, teachingRequest } from "./desktop.ts";
import { desktopKey, verifyDesktopOperation } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { withBrowserWorkspace } from "./browser-workspace.ts";
import { CaptureCommandSchema, DesktopTeachInputSchema, TEACH_PROTECTED_INPUT_BYTES } from "../../../packages/contracts/src/teach-task.ts";
import { type Workspace, WorkspaceError } from "./workspace.ts";
import { boundedVisualMedia, openVisualMedia } from "./visual-media.ts";
import { serveTerminal } from "./terminal.ts";

/** Longest the API waits for a request body. */
const BODY_TIMEOUT_MS = 5_000;
const HEADERS_MAX_BYTES = 8 * 1024;

const STATUS: Readonly<Record<ComputerError, number>> = {
  unauthorized: 401,
  authority_refused: 403,
  invalid_request: 400,
  busy: 409,
  already_exists: 409,
  path_refused: 403,
  not_found: 404,
  not_a_file: 409,
  not_a_directory: 409,
  binary_unsupported: 415,
  too_large: 413,
  insufficient_space: 507,
  unavailable: 503,
  unknown_profile: 404,
  failed: 500,
};

export interface ComputerDesktop {
  /** The screen endpoints once the desktop is attached. */
  screen(): Record<ScreenMode, string> | undefined;
  /** Connects to the desktop the supervisor started; resolves false when it never became ready. */
  attach(): Promise<boolean>;
  /** Calls the listener when an attached desktop exits. */
  onLost?(listener: () => void): void;
}

export interface ComputerApiOptions {
  token: string;
  workspace: Workspace;
  checkAuthority(authority: SandboxAuthority, signature: string, existingJob?: boolean): boolean;
  /** May probe (the egress proxy): answered fresh on each request. */
  health(): ComputerHealth | Promise<ComputerHealth>;
  /** Lists processes outside the runtime and terminal groups for shell cleanup checks. */
  strays?: () => number[];
  /** Where the owner terminal starts (default /workspace; tests use a temporary folder). */
  terminalCwd?: string;
  /** A managed desktop, started by the supervisor only when a desktop operation needs it. */
  desktop?: ComputerDesktop;
  agent?: { catalog: ReadonlyMap<string, AgentProfile> };
  /** Ends this computer once nothing runs in it; the supervisor replaces it on next use. */
  retire?(): void;
  sessionCapacity?: number;
}

class RequestError extends Error {
  // A plain field: Node runs this file by type stripping, which has no parameter properties.
  readonly code: ComputerError;
  constructor(code: ComputerError) {
    super(code);
    this.code = code;
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function* transferChunks(request: IncomingMessage, progress: () => void) {
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    progress();
    yield chunk;
  }
}

async function sendFileStream(stream: ReturnType<Workspace["download"]>["stream"], response: ServerResponse, parent = new AbortController().signal) {
  if (!stream) { response.end(); return; }
  const idle = fileTransferIdle(parent);
  try {
    await pipeline(stream, async function* (source) {
      for await (const chunk of source) {
        idle.progress();
        yield chunk;
      }
    }, response, { signal: idle.signal });
  } finally {
    idle.close();
  }
}

const refuse = (response: ServerResponse, code: ComputerError) => send(response, STATUS[code], { error: code });

/** The body as JSON, refusing a declared or actual size past the bound and a slow sender. */
export function readBody(request: IncomingMessage, max: number = SANDBOX_BODY_MAX_BYTES): Promise<unknown> {
  const declared = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > max) return Promise.reject(new RequestError("too_large"));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      request.destroy();
      reject(new RequestError("invalid_request"));
    }, BODY_TIMEOUT_MS);
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        clearTimeout(timer);
        request.destroy();
        reject(new RequestError("too_large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new RequestError("invalid_request"));
      }
    });
    request.on("error", () => {
      clearTimeout(timer);
      reject(new RequestError("invalid_request"));
    });
  });
}

/**
 * /health reports readiness booleans. Private routes check COMPUTER_TOKEN before reading input.
 * Tool requests also need signed authority and a bounded body. The terminal runs concurrently
 * with the bot. A tool command stops when its
 * deadline or authority expires or when the caller disconnects. Errors are fixed codes.
 */
export function createComputerServer(options: ComputerApiOptions): Server {
  const kubernetes = process.env.OWNBOT_KUBERNETES === "1";
  const control = kubernetes ? createScreenControl(options.token) : undefined;
  const ownerUploads = new Map<string, { expiresAt: number; renew(expiresAt: number): void }>();
  const transfers = new Map<string, { authority: SandboxAuthority; renew(expiresAt: number): void }>();
  const beginTransfer = (authority: SandboxAuthority, response: ServerResponse) => {
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout>;
    const renew = (expiresAt: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => controller.abort(), Math.max(1, expiresAt - Date.now()));
    };
    const dispose = () => {
      clearTimeout(deadline);
      transfers.delete(authority.operationId);
      response.removeListener("close", abort);
    };
    const abort = () => controller.abort();
    response.once("close", abort);
    renew(authority.expiresAt);
    transfers.set(authority.operationId, { authority, renew });
    return { signal: controller.signal, dispose };
  };
  const capacity = options.sessionCapacity ?? 3;
  const sessions = createSessionRegistry(capacity);
  const retirement = new AbortController();
  const viewers = new Set<Duplex>();
  let terminalActive = false;
  let executing = false;
  let retired = false;
  const strays = options.strays ?? strayProcesses;
  const runShell: typeof runCommand = async (command) => {
    const agentsStarted = sessions.agentsStarted;
    const overlapsAgent = sessions.agentsActive;
    const prior = new Set(strays());
    // Ignore existing processes and skip attribution when a CLI overlaps the command.
    return runCommand({ ...command, strays: () => overlapsAgent || sessions.agentsStarted !== agentsStarted
      ? [] : strays().filter((pid) => !prior.has(pid)) });
  };
  const jobs = createShellJobs(runShell);
  let maintenance: { id: string; expiresAt: number } | undefined;
  const maintaining = () => Boolean(maintenance && maintenance.expiresAt > Date.now());
  const busyForMaintenance = () => jobs.active || sessions.active || executing || terminalActive ||
    ownerUploads.size > 0 || transfers.size > 0 || Boolean(control?.inUse() || control?.busy());
  const retireIfIdle = () => {
    if (!retired && sessions.retiring && !sessions.active && viewers.size === 0) {
      retired = true;
      options.retire?.();
    }
  };
  const trackViewer = (socket: Duplex) => {
    viewers.add(socket);
    socket.once("close", () => { viewers.delete(socket); retireIfIdle(); });
  };
  const markRetiring = () => {
    sessions.markRetiring();
    retirement.abort(COMPUTER_RETIRING);
    retireIfIdle();
  };
  // A desktop that failed or exited is not restarted in place. Running work ends normally (its
  // desktop operations fail), then the computer retires and the supervisor replaces it.
  options.desktop?.onLost?.(markRetiring);
  const hasToken = (request: IncomingMessage) => {
    const header = request.headers.authorization ?? "";
    return header.startsWith("Bearer ") && sameSecret(header.slice(7), options.token);
  };

  const authorized = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> => {
    if (maintaining()) throw new RequestError("busy");
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new RequestError("invalid_request");
    if (!options.checkAuthority(parsed.data.authority, parsed.data.signature)) throw new RequestError("authority_refused");
    return parsed.data;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = request.url ?? "";
    if (request.method === "GET" && path === "/health") return send(response, 200, await options.health());
    if (!hasToken(request)) return refuse(response, "unauthorized");
    if (kubernetes && request.method === "POST" && path === "/v1/workspace/maintenance") {
      const body = await readBody(request, 1024).catch(() => null) as { id?: unknown; action?: unknown } | null;
      if (typeof body?.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id)) return refuse(response, "invalid_request");
      if (body.action === "release") {
        if (maintenance?.id === body.id) maintenance = undefined;
      } else if (body.action === "hold") {
        if ((maintaining() && maintenance?.id !== body.id) || busyForMaintenance()) return refuse(response, "busy");
        maintenance = { id: body.id, expiresAt: Date.now() + WORKSPACE_OPERATION_TIMEOUT_MS };
      } else return refuse(response, "invalid_request");
      return send(response, 200, { ok: true });
    }
    if (maintaining() && path !== "/jobs/activity") return refuse(response, "busy");
    if (request.method === "POST" && path === "/files/renew") {
      try {
        const { authority, transferId } = authorized(FileTransferRenewalSchema, await readBody(request, 8192));
        const active = transfers.get(transferId);
        const prior = active?.authority;
        if (!prior || prior.botId !== authority.botId || prior.generation !== authority.generation ||
            prior.fence !== authority.fence || prior.userId !== authority.userId ||
            prior.runId !== authority.runId || prior.sessionId !== authority.sessionId ||
            prior.expiresAt <= Date.now() || authority.expiresAt <= prior.expiresAt) return refuse(response, "authority_refused");
        active.authority = authority;
        active.renew(authority.expiresAt);
        return send(response, 200, { renewed: true });
      } catch (error) {
        return refuse(response, error instanceof RequestError ? error.code : "failed");
      }
    }
    if (control && options.desktop?.screen() && request.method === "POST" && path === "/v1/screen/control-lease") {
      const body = await readBody(request, 1024).catch(() => null);
      if (maintaining() || sessions.retiring) return refuse(response, "busy");
      return control.change(body) ? send(response, 200, { ok: true }) : refuse(response, "busy");
    }
    if (request.method === "GET" && path === "/jobs/activity") {
      response.setHeader(COMPUTER_SESSIONS_HEADER, String(capacity));
      const activity: z.input<typeof RuntimeActivitySchema> = {
        active: jobs.active || sessions.active || (kubernetes && !sessions.retiring && terminalActive) || Boolean(control?.busy()),
        ...(sessions.retiring ? { retiring: true } : {}),
        ...(control ? { screenControl: !sessions.retiring && control.inUse() } : {}),
      };
      return send(response, 200, activity);
    }
    if (request.method === "POST" && (path === "/jobs/status" || path === "/jobs/cancel")) {
      try {
        const { authority, jobId } = authorized(CommandJobControlSchema, await readBody(request, SANDBOX_BODY_MAX_BYTES));
        if (!jobId.startsWith(`${authority.generation}.`)) return refuse(response, "not_found");
        const job = path === "/jobs/status" ? jobs.status(jobId) : await jobs.cancel(jobId);
        return job ? send(response, 200, job) : refuse(response, "not_found");
      } catch (error) {
        return refuse(response, error instanceof RequestError ? error.code : "failed");
      }
    }
    if (options.desktop && request.method === "POST" && path === "/v1/desktop/attach") {
      if (await options.desktop.attach()) return send(response, 200, { desktop: true });
      markRetiring();
      return refuse(response, "unavailable");
    }
    if (options.desktop?.screen() && path.startsWith("/v1/screen/")) return computerScreenAsset(request, response);
    if (options.desktop?.screen() && request.method === "POST" && path === "/v1/screenshot") {
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(5_000)]);
      try {
        const frame = await requestDesktopScreenshot(options.token, signal);
        const size = ownerUploadSize(frame.headers["content-length"]);
        if (frame.statusCode !== 200 || frame.headers["content-type"] !== "image/jpeg" || !size || size > SCREENSHOT_MAX_BYTES) {
          frame.destroy();
          return refuse(response, "unavailable");
        }
        response.writeHead(200, { "content-type": "image/jpeg", "content-length": size, "cache-control": "no-store" });
        response.strictContentLength = true;
        await pipeline(frame, response, { signal });
      } catch {
        if (response.headersSent) response.destroy();
        else refuse(response, "unavailable");
      }
      return;
    }
    if (request.method === "POST" && path === "/v1/owner-files/renew") {
      try {
        const body = await readBody(request, 1024) as { id?: string; expiresAt?: number };
        const active = typeof body?.id === "string" ? ownerUploads.get(body.id) : undefined;
        const expiresAt = body?.expiresAt;
        const now = Date.now();
        if (!active || active.expiresAt <= now || typeof expiresAt !== "number" ||
            !Number.isSafeInteger(expiresAt) || expiresAt <= active.expiresAt || expiresAt > now + SCREEN_TTL_MS) {
          return refuse(response, "authority_refused");
        }
        active.renew(expiresAt);
        return send(response, 200, { renewed: true });
      } catch (error) {
        return refuse(response, error instanceof RequestError ? error.code : "failed");
      }
    }
    if (request.method === "POST" && path === "/v1/owner-files/upload") {
      const lease = control?.lease(request.headers["x-ownbot-screen-session"]);
      if (control && !lease) return refuse(response, "authority_refused");
      const size = ownerUploadSize(request.headers[OWNER_UPLOAD_SIZE_HEADER]);
      const expiresAt = Number(request.headers["x-ownbot-expires-at"]);
      const remaining = expiresAt - Date.now();
      try {
        if (size === null) return refuse(response, "invalid_request");
        if (!Number.isSafeInteger(expiresAt) || remaining <= 0 || remaining > SCREEN_TTL_MS) return refuse(response, "authority_refused");
        const encodedPath = Buffer.from(String(request.headers["x-ownbot-path"] ?? ""), "base64url");
        const parsed = OwnerUploadPathSchema.safeParse(encodedPath.toString("utf8"));
        if (!parsed.success) return refuse(response, "path_refused");
        const uploadId = request.headers["x-ownbot-upload-id"];
        if (uploadId !== undefined && (typeof uploadId !== "string" || !/^[0-9a-f-]{36}$/.test(uploadId) || ownerUploads.has(uploadId))) {
          return refuse(response, "invalid_request");
        }
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const onRevoke = () => disconnected.abort();
        lease?.abort.signal.addEventListener("abort", onRevoke, { once: true });
        const control = { expiresAt, renew: (expiry: number) => {
          control.expiresAt = expiry;
          clearTimeout(deadline);
          deadline = setTimeout(() => disconnected.abort(), Math.max(1, expiry - Date.now()));
        } };
        let deadline: ReturnType<typeof setTimeout>;
        control.renew(Math.min(expiresAt, lease?.expiresAt ?? expiresAt));
        lease?.renewals.add(control.renew);
        if (uploadId) ownerUploads.set(uploadId, control);
        const idle = fileTransferIdle(disconnected.signal);
        const { signal } = idle;
        const abort = () => request.destroy();
        signal.addEventListener("abort", abort, { once: true });
        try {
          const result = await options.workspace.writeRaw(parsed.data, transferChunks(request, idle.progress), size, signal, {
            createAttachmentFolders: false, expiresAt: () => control.expiresAt,
          });
          send(response, 200, result);
        } finally {
          lease?.abort.signal.removeEventListener("abort", onRevoke);
          lease?.renewals.delete(control.renew);
          clearTimeout(deadline!);
          if (uploadId) ownerUploads.delete(uploadId);
          idle.close();
          signal.removeEventListener("abort", abort);
        }
      } catch (error) {
        refuse(response, error instanceof WorkspaceError ? error.code : "failed");
      } finally {
        if (!request.complete) request.resume();
      }
      return;
    }
    if (request.method === "POST" && (path === "/v1/owner-files/list" || path === "/v1/owner-files/download")) {
      try {
        const body = OwnerFilePathSchema.safeParse(await readBody(request, 8_192));
        if (!body.success) return refuse(response, "path_refused");
        if (path.endsWith("/list")) return send(response, 200, options.workspace.list(body.data.path, false));
        const { size, stream } = options.workspace.download(body.data.path);
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": size, "cache-control": "no-store" });
        response.strictContentLength = true;
        await sendFileStream(stream, response);
      } catch (error) {
        if (response.headersSent) response.destroy();
        else refuse(response, error instanceof WorkspaceError || error instanceof RequestError ? error.code : "failed");
      }
      return;
    }
    if (options.desktop?.screen() && request.method === "POST" && path === "/teach") {
      const body = CaptureCommandSchema.safeParse(await readBody(request, 512).catch(() => null));
      if (!body.success) return refuse(response, "invalid_request");
      if (control) return send(response, 200, await control.capture(request.headers["x-ownbot-screen-session"], body.data));
      const result = await teachingRequest(options.token, body.data).catch(() => ({ status: "unavailable" }));
      return send(response, 200, result);
    }
    if (options.desktop?.screen() && request.method === "POST" && path === "/teach/protected-input") {
      const body = DesktopTeachInputSchema.safeParse(await readBody(request, TEACH_PROTECTED_INPUT_BYTES).catch(() => null));
      if (!body.success) return refuse(response, "invalid_request");
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      if (response.destroyed) disconnected.abort();
      const lease = control?.lease(request.headers["x-ownbot-screen-session"]);
      if (control && (!lease || lease.teaching?.id !== body.data.id || lease.teaching.expiresAt <= Date.now())) return refuse(response, "authority_refused");
      const signal = lease ? AbortSignal.any([lease.abort.signal, disconnected.signal]) : disconnected.signal;
      const result = await protectedTeachingRequest(options.token, body.data, signal).catch(() => ({ status: "unavailable" }));
      return send(response, 200, result);
    }
    if (options.desktop?.screen() && request.method === "POST" && DESKTOP_ROUTES.some((route) => path === `/${route}`)) {
      const body = DesktopEnvelopeSchema.safeParse(await readBody(request, DESKTOP_BODY_LIMIT).catch(() => null));
      if (maintaining()) return refuse(response, "busy");
      if (!body.success || `/${desktopRoute(body.data.operation)}` !== path) return refuse(response, "invalid_request");
      const key = desktopKey(options.token);
      if (!verifyDesktopOperation(key, body.data)) return refuse(response, "authority_refused");
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      if (response.destroyed) disconnected.abort();
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(Math.max(0, body.data.authority.expiresAt - Date.now()))]);
      const finishOperation = control?.beginOperation();
      if (control && !finishOperation) return send(response, 200, { error: "busy" });
      try {
        const result = await withBrowserWorkspace(options.workspace, key, body.data, signal,
          () => desktopRequest(options.token, path, body.data, signal));
        if (body.data.operation.command === "observe" && body.data.operation.save && "image" in result) {
          const remaining = body.data.authority.expiresAt - Date.now();
          if (remaining <= 0 || response.destroyed) return refuse(response, "authority_refused");
          const name = `screenshot-${randomUUID()}.jpg`;
          const bytes = Buffer.from(result.image, "base64");
          await options.workspace.writeRaw(name, (async function* () { yield bytes; })(), bytes.length, AbortSignal.timeout(remaining));
          return send(response, 200, { ok: true, path: name });
        }
        return send(response, 200, result);
      } catch {
        return refuse(response, "unavailable");
      } finally {
        finishOperation?.();
      }
    }
    const fetchMedia = path === "/media/fetch";
    const readRaw = path === "/files/read-raw";
    const writeRaw = path === "/files/write-raw";
    const verifyNativePath = path === "/files/verify-native-path";
    if (request.method !== "POST" || !["/exec", "/jobs/start", "/media/fetch", "/files/list", "/files/read", "/files/write", "/files/read-raw", "/files/write-raw", "/files/verify-native-path"].includes(path)) return refuse(response, "not_found");
    const end = path === "/exec" && (executing || jobs.active || jobs.dirty) ? undefined : sessions.startOperation(fetchMedia || readRaw || verifyNativePath);
    if (!end) {
      request.resume();
      return refuse(response, "busy");
    }
    try {
      if (writeRaw) {
        const header = request.headers["content-length"];
        if (typeof header !== "string" || !/^\d+$/.test(header)) return refuse(response, "invalid_request");
        const sizeBytes = Number(header);
        if (!Number.isSafeInteger(sizeBytes)) return refuse(response, "too_large");
        let authority: unknown;
        let target: string;
        try {
          authority = JSON.parse(Buffer.from(String(request.headers["x-ownbot-authority"] ?? ""), "base64url").toString("utf8"));
          // The path header uses percent-encoded UTF-8, including literal percent signs.
          target = decodeURIComponent(String(request.headers["x-ownbot-path"] ?? ""));
        } catch {
          return refuse(response, "invalid_request");
        }
        const write = authorized(WriteRawRequestSchema, { authority, signature: request.headers["x-ownbot-signature"], path: target });
        const transfer = beginTransfer(write.authority, response);
        const idle = fileTransferIdle(transfer.signal);
        const { signal } = idle;
        const abort = () => request.destroy();
        signal.addEventListener("abort", abort, { once: true });
        try {
          return send(response, 200, await options.workspace.writeRaw(write.path, transferChunks(request, idle.progress), sizeBytes, signal));
        } finally {
          transfer.dispose();
          idle.close();
          signal.removeEventListener("abort", abort);
        }
      }
      const body = await readBody(request, SANDBOX_BODY_MAX_BYTES);
      if (fetchMedia) {
        const fetch = authorized(VisualMediaRequestSchema, body);
        if (!sessions.acceptsRead(fetch.authority)) return refuse(response, "busy");
        const transfer = beginTransfer(fetch.authority, response);
        try {
          const { response: upstream, length, signal } = await openVisualMedia(fetch.url, fetch.maxBytes, transfer.signal);
          response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store",
            ...(length !== undefined ? { "content-length": length } : {}) });
          await pipeline(boundedVisualMedia(upstream, fetch.maxBytes), response, { signal });
        } finally {
          transfer.dispose();
        }
        return;
      }
      if (readRaw) {
        const read = authorized(ReadRawRequestSchema, body);
        if (!sessions.acceptsRead(read.authority)) {
          return refuse(response, "busy");
        }
        const { size, stream } = options.workspace.download(read.path, read.maxBytes);
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": size, "cache-control": "no-store" });
        response.strictContentLength = true;
        const transfer = beginTransfer(read.authority, response);
        try {
          await sendFileStream(stream, response, transfer.signal);
        } finally {
          transfer.dispose();
        }
        return;
      }
      if (path === "/exec") return await exec(authorized(ExecRequestSchema, body), response);
      if (path === "/jobs/start") {
        const parsed = CommandJobStartSchema.safeParse(body);
        if (!parsed.success) return refuse(response, "invalid_request");
        const spec = parsed.data;
        const id = `${spec.authority.generation}.${spec.authority.operationId}`;
        const existing = jobs.status(id);
        if (!options.checkAuthority(spec.authority, spec.signature, existing !== undefined)) return refuse(response, "authority_refused");
        if (existing) return send(response, 200, existing);
        if (executing || jobs.active || jobs.dirty) return refuse(response, "busy");
        if (response.destroyed || spec.authority.expiresAt <= Date.now()) return refuse(response, "authority_refused");
        const cwd = options.workspace.openDirectory(spec.cwd ?? ".");
        try {
          const job = jobs.start(id, {
            command: spec.command, cwd: `/proc/self/fd/${cwd}`, timeoutMs: spec.timeoutMs,
          });
          return job ? send(response, 200, job) : refuse(response, "busy");
        } finally { closeSync(cwd); }
      }
      if (path === "/files/list") {
        const { path: target } = authorized(ListRequestSchema, body);
        return send(response, 200, options.workspace.list(target));
      }
      if (verifyNativePath) {
        const check = authorized(VerifyNativePathRequestSchema, body);
        if (!sessions.acceptsRead(check.authority)) return refuse(response, "busy");
        options.workspace.verifyNativePath(check.path, check.allowMissing);
        return send(response, 200, { ok: true });
      }
      if (path === "/files/read") {
        const read = authorized(ReadRequestSchema, body);
        return send(response, 200, options.workspace.read(read.path, read.maxBytes));
      }
      const write = authorized(WriteRequestSchema, body);
      return send(response, 200, options.workspace.write(write.path, write.content, write.append));
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof RequestError || error instanceof WorkspaceError) return refuse(response, error.code);
      return refuse(response, "failed");
    } finally {
      if (writeRaw && !request.complete) request.resume();
      end();
      retireIfIdle();
    }
  };

  const exec = async (request: z.output<typeof ExecRequestSchema>, response: ServerResponse): Promise<void> => {
    const cwdFd = options.workspace.openDirectory(request.cwd ?? ".");
    const abort = new AbortController();
    // The caller left: the command stops.
    response.on("close", () => abort.abort());
    const timeoutMs = Math.max(1, Math.min(request.timeoutMs, request.authority.expiresAt - Date.now()));
    if (executing || jobs.active || jobs.dirty) { closeSync(cwdFd); return refuse(response, "busy"); }
    executing = true;
    response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    try {
      await runShell({
        command: request.command,
        cwd: `/proc/self/fd/${cwdFd}`,
        timeoutMs,
        signal: abort.signal,
        onFrame: (frame) => void response.write(`${JSON.stringify(frame)}\n`),
      });
    } finally {
      executing = false;
      closeSync(cwdFd);
      response.end();
    }
  };

  const server = createServer({ maxHeaderSize: HEADERS_MAX_BYTES, requestTimeout: 0, headersTimeout: BODY_TIMEOUT_MS },
    (request, response) => handle(request, response).catch(() => refuse(response, "failed")));
  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/v1/terminal") {
      if (terminalActive || sessions.retiring || maintaining() || !hasToken(request)) {
        socket.on("error", () => socket.destroy());
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      terminalActive = true;
      trackViewer(socket);
      void serveTerminal(request, socket, head, options.terminalCwd, retirement.signal).catch(() => socket.destroy()).finally(() => {
        terminalActive = false;
      });
      return;
    }
    if (maintaining()) return void socket.destroy();
    const screen = options.desktop?.screen();
    if (screen && request.url?.startsWith("/v1/screen/")) {
      if (!hasToken(request) || sessions.retiring) return void socket.destroy();
      if (control && request.url !== "/v1/screen/view") {
        const id = /^\/v1\/screen\/control\/([a-f0-9-]{36})$/.exec(request.url)?.[1];
        const lease = id && control.lease(id);
        if (!lease) return void socket.destroy();
        trackViewer(socket);
        computerScreenSocket(request, socket, head, screen, "control", AbortSignal.any([retirement.signal, lease.abort.signal]));
      } else {
        trackViewer(socket);
        computerScreenSocket(request, socket, head, screen, undefined, retirement.signal);
      }
      return;
    }
    socket.on("error", () => socket.destroy());
    if (request.method !== "GET" || request.url !== "/agent/stdio" || request.headers.upgrade !== AGENT_STDIO_PROTOCOL || head.length) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (!hasToken(request)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const agent = options.agent && !jobs.dirty ? sessions.startAgent() : undefined;
    if (!options.agent || !agent) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${AGENT_STDIO_PROTOCOL}\r\n${AGENT_STDIO_RENEWAL_HEADER}: 1\r\n${AGENT_STDIO_PLAN_USAGE_HEADER}: 1\r\n\r\n`);
    void serveAgentStdio(socket, { ...options.agent, checkAuthority: options.checkAuthority, workspace: options.workspace,
      onAuthorized: agent.authorize, canSpawn: () => !sessions.retiring,
    }).finally(() => { agent.end(); retireIfIdle(); });
  });
  return server;
}

export function readyFields(offline: boolean, uptimeSeconds: number) {
  return { offline, bootMs: Math.round(uptimeSeconds * 1000) };
}
