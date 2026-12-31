import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { type Duplex, Readable } from "node:stream";
import {
  AgentStdioError,
  type AgentStdioSession,
  type AgentStdioLaunch,
  type CommandRequest,
  type ComputerRef,
  type ProcessEvent,
  type SandboxContext,
  SandboxRequestError,
  SandboxUnavailableError,
} from "@ownbot/adapter-kit";
import {
  AGENT_STDIO_MAX_BYTES,
  fileTransferIdle,
  AGENT_STDIO_MAX_CHUNK,
  AGENT_STDIO_PROTOCOL,
  AGENT_STDIO_RENEWAL_HEADER,
  AGENT_STDIO_PLAN_USAGE_HEADER,
  AGENT_STDIO_OUTPUT_MAX_LINE,
  DESKTOP_BODY_LIMIT, DESKTOP_RESPONSE_LIMIT, DESKTOP_START_TIMEOUT_MS, DESKTOP_TIMEOUT_MS, TAKEOVER_TIMEOUT_MS, DesktopResultSchema, desktopRoute, type DesktopDispatch, type DesktopOperation,
  desktopKey, sealDesktopFill, signDesktopOperation,
  AgentStdioOutputSchema,
  readAgentStdioLines,
  type ComputerError,
  type VisualMediaKind,
  ComputerErrorSchema,
  ComputerHealthSchema,
  type EnsureResponse,
  ListResponseSchema,
  ProcessFrameSchema,
  type ProviderUsageWindow,
  ReadResponseSchema,
  SANDBOX_OUTPUT_MAX_BYTES,
  type SandboxAuthority,
  WriteResponseSchema,
  VerifyNativePathResponseSchema,
  authorityPayload,
} from "@ownbot/adapter-kit";
import type { z } from "zod";
import { observeProviderUsage } from "./provider-usage.ts";
import { type ComputerConnector, connectorFetch, connectorRequestOptions } from "./supervisor-tunnel.ts";

const FILE_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 5_000;
/** Time for the computer's TERM grace, session cleanup, and exit frame. */
const AGENT_STDIO_STOP_GRACE_MS = 10_000;
const AGENT_STDIO_RENEWAL_ACK_MS = 5_000;
/** Longest NDJSON line of /exec: an 8 KiB frame JSON-escaped, with its envelope. */
const EXEC_LINE_MAX_BYTES = 64 * 1024;
/** Most bytes one /exec response may carry: the output bound, escaped, plus envelopes. */
const EXEC_RESPONSE_MAX_BYTES = 6 * SANDBOX_OUTPUT_MAX_BYTES + 64 * 1024;
export const RESPONSE_MAX_BYTES = 512 * 1024;

/** HMAC-SHA256 of the authority with the generation's computer token (contracts sandbox.ts). */
export function signAuthority(token: string, authority: SandboxAuthority): string {
  return createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");
}

/** Reads a response body, refusing one past `max` bytes. */
export async function readBounded(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new SandboxUnavailableError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}


/** Operations on the signed API of a bootstrapped OwnBot computer. */
export abstract class ManagedComputerClient {
  /** Requests to the computer's own API; through `connector` when the host cannot route to it. */
  private readonly computerFetch: typeof globalThis.fetch;

  protected constructor(protected readonly fetch: typeof globalThis.fetch, private readonly connector?: ComputerConnector) {
    this.computerFetch = connector ? connectorFetch(connector) : fetch;
  }

  protected abstract known(computer: ComputerRef): EnsureResponse & { webAccess: boolean };

  protected reportAgentUsage(_request: AgentStdioLaunch, _report: { sessionStartedAt: number; windows: ProviderUsageWindow[] }): void {}

  protected json(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  private async computerRequest(computer: ComputerRef, path: string, body: Record<string, unknown> | null, context: SandboxContext, timeoutMs?: number): Promise<Response> {
    const ensured = this.known(computer);
    const url = `http://${ensured.endpoint.host}:${ensured.endpoint.port}${path}`;
    const signed = body === null ? undefined : JSON.stringify({ ...body, authority: context.authority, signature: signAuthority(ensured.token, context.authority) });
    try {
      return await this.computerFetch(url, {
        method: body === null ? "GET" : "POST",
        headers: { authorization: `Bearer ${ensured.token}`, ...(signed ? { "content-type": "application/json" } : {}) },
        ...(signed ? { body: signed } : {}),
        signal: timeoutMs === undefined ? context.signal : AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]),
        redirect: "error",
      });
    } catch {
      context.signal.throwIfAborted();
      throw new SandboxUnavailableError();
    }
  }

  /** A refusal's fixed code, or unavailable for anything else. */
  protected async refusal(response: Response): Promise<never> {
    const parsed = ComputerErrorSchema.safeParse(this.json(await readBounded(response, 4096).catch(() => "")));
    if (!parsed.success || parsed.data.error === "unavailable") throw new SandboxUnavailableError();
    throw new SandboxRequestError(parsed.data.error as ComputerError);
  }

  protected async call<T extends z.ZodTypeAny>(computer: ComputerRef, path: string, body: Record<string, unknown>, schema: T, context: SandboxContext): Promise<z.output<T>> {
    const response = await this.computerRequest(computer, path, body, context, FILE_TIMEOUT_MS);
    if (!response.ok) return this.refusal(response);
    const parsed = schema.safeParse(this.json(await readBounded(response, RESPONSE_MAX_BYTES)));
    if (!parsed.success) throw new SandboxUnavailableError();
    return parsed.data;
  }

  protected async checkHealth(computer: ComputerRef, context: SandboxContext, requireShellIsolation = false): Promise<void> {
    const response = await this.computerRequest(computer, "/health", null, context, HEALTH_TIMEOUT_MS);
    const health = ComputerHealthSchema.safeParse(this.json(await readBounded(response, 4096)));
    // A computer without its guard, its expected network, its egress proxy or its workspace is never used (fail closed).
    if (!response.ok || !health.success || !health.data.ready || !health.data.guard || (!this.known(computer).webAccess && !health.data.offline) || !health.data.proxy || !health.data.workspace ||
        (requireShellIsolation && (!health.data.shellIsolation || health.data.shellIsolation === "none"))) {
      throw new SandboxUnavailableError();
    }
  }

  async prepare(computer: ComputerRef, _permit: unknown, context: SandboxContext): Promise<void> {
    await this.checkHealth(computer, context);
  }

  protected async dispatchDesktop(computer: ComputerRef, dispatch: DesktopDispatch, context: SandboxContext, send: (path: string, envelope: Record<string, unknown>, timeout: number) => Promise<Response>) {
    const { authority, fileMaxBytes } = context;
    const key = desktopKey(this.known(computer).token);
    const operation: DesktopOperation = dispatch.command === "act" ? { command: "act", actions: dispatch.actions.map((action) =>
      action.kind === "fill_secret" ? { kind: action.kind, ref: action.ref, sealed: sealDesktopFill(key, action.fill) } : action,
    ) } : dispatch;
    const envelope = { operation, authority, fileMaxBytes, signature: signDesktopOperation(key, authority, operation, fileMaxBytes) };
    if (Buffer.byteLength(JSON.stringify(envelope)) > DESKTOP_BODY_LIMIT) return { error: "action_refused" } as const;
    // The first desktop operation also waits for the supervisor to start the desktop.
    const timeout = DESKTOP_START_TIMEOUT_MS + DESKTOP_TIMEOUT_MS + 7_000 + (operation.command === "takeover" ? TAKEOVER_TIMEOUT_MS : 0);
    const response = await send(desktopRoute(operation), envelope, timeout);
    const data = this.json(await readBounded(response, DESKTOP_RESPONSE_LIMIT));
    if (!response.ok) throw new SandboxUnavailableError();
    const parsed = DesktopResultSchema.safeParse(data);
    if (!parsed.success) throw new SandboxUnavailableError();
    return parsed.data;
  }

  async *execute(computer: ComputerRef, request: CommandRequest, _permit: unknown, context: SandboxContext): AsyncIterable<ProcessEvent> {
    const response = await this.computerRequest(
      computer,
      "/exec",
      { command: request.command, ...(request.cwd !== undefined ? { cwd: request.cwd } : {}), timeoutMs: request.timeoutMs },
      context,
      request.timeoutMs + 10_000,
    );
    if (!response.ok) await this.refusal(response);
    const reader = response.body?.getReader();
    if (!reader) throw new SandboxUnavailableError();
    const decoder = new TextDecoder();
    let buffered = "";
    let received = 0;
    let exited = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > EXEC_RESPONSE_MAX_BYTES) throw new SandboxUnavailableError();
        buffered += decoder.decode(value, { stream: true });
        for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line === "") continue;
          const frame = ProcessFrameSchema.safeParse(this.json(line));
          if (!frame.success || exited) throw new SandboxUnavailableError();
          if (frame.data.type === "exit") exited = true;
          yield frame.data;
        }
        if (Buffer.byteLength(buffered) > EXEC_LINE_MAX_BYTES) throw new SandboxUnavailableError();
      }
    } catch (error) {
      context.signal.throwIfAborted();
      throw error instanceof SandboxUnavailableError ? error : new SandboxUnavailableError();
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!exited) throw new SandboxUnavailableError();
  }

  async openAgentStdio(computer: ComputerRef, request: AgentStdioLaunch, _permit: unknown, context: SandboxContext): Promise<AgentStdioSession> {
    const { endpoint, token } = this.known(computer);
    const { personalProviderHome: _personalProviderHome, ...agentRequest } = request;
    const signal = context.signal;
    signal.throwIfAborted();
    const sessionStartedAt = Date.now();
    const usage = new Map<ProviderUsageWindow["kind"], ProviderUsageWindow>();
    let nextReportAt = 0;
    const reportUsage = () => {
      if (!usage.size) return;
      const windows = [...usage.values()];
      usage.clear();
      nextReportAt = Date.now() + 5000;
      const report = { sessionStartedAt, windows };
      this.reportAgentUsage(request, report);
    };
    const observeUsage = observeProviderUsage(request.profile, (windows) => {
      for (const window of windows) usage.set(window.kind, window);
      if (Date.now() >= nextReportAt) reportUsage();
    });
    const { socket, supportsRenewal, readsPlanUsage } = await new Promise<{ socket: Duplex; supportsRenewal: boolean; readsPlanUsage: boolean }>((resolve, reject) => {
      const req = httpRequest({
        hostname: endpoint.host, port: endpoint.port, path: "/agent/stdio",
        ...(this.connector ? connectorRequestOptions(this.connector, endpoint.host, endpoint.port, signal) : { agent: false }),
        headers: { authorization: `Bearer ${token}`, connection: "Upgrade", upgrade: AGENT_STDIO_PROTOCOL },
      });
      const abort = () => { req.destroy(new AgentStdioError("connection_lost")); };
      const timer = setTimeout(() => req.destroy(new AgentStdioError("connection_timeout")), 5_000);
      const detach = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
      signal.addEventListener("abort", abort, { once: true });
      req.once("error", (error) => { detach(); reject(error instanceof AgentStdioError ? error : new AgentStdioError("connection_lost")); });
      req.once("response", (response) => {
        detach();
        response.destroy();
        reject(response.statusCode === 409 ? new SandboxRequestError("busy") : new AgentStdioError("connection_refused"));
      });
      req.once("upgrade", (response, upgraded, head) => {
        detach();
        upgraded.on("error", () => upgraded.destroy());
        if (response.statusCode !== 101 || response.headers.upgrade !== AGENT_STDIO_PROTOCOL || head.length) {
          upgraded.destroy();
          reject(new AgentStdioError("invalid_output"));
          return;
        }
        resolve({
          socket: upgraded, supportsRenewal: response.headers[AGENT_STDIO_RENEWAL_HEADER] === "1",
          readsPlanUsage: response.headers[AGENT_STDIO_PLAN_USAGE_HEADER] === "1",
        });
      });
      req.end();
    });
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    let renewal: { operationId: string; answer(accepted: boolean): void; fail(): void } | undefined;
    const stop = () => { socket.destroy(); };
    // Keep reading after a stop or abort so the computer can confirm CLI session cleanup.
    const end = () => {
      if (socket.destroyed || socket.writableEnded) return;
      socket.end();
      endTimer = setTimeout(() => socket.destroy(new AgentStdioError("shutdown_timeout")), AGENT_STDIO_STOP_GRACE_MS).unref();
    };
    socket.once("close", () => { clearTimeout(endTimer); signal.removeEventListener("abort", end); renewal?.fail(); });
    const send = (frame: unknown) => new Promise<void>((resolve, reject) => {
      if (socket.destroyed || socket.writableEnded) return reject(new AgentStdioError("connection_lost"));
      socket.write(`${JSON.stringify(frame)}\n`, (error) => error ? reject(new AgentStdioError("connection_lost")) : resolve());
    });
    try {
      await send({ ...agentRequest, authority: context.authority, signature: signAuthority(token, context.authority) });
    } catch (error) {
      stop();
      throw error;
    }
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();

    // Both counts restart when the computer accepts a renewed authority, as they do there.
    let sent = 0;
    let received = 0;
    let stdinClosed = false;
    const events = async function* () {
      try {
        for await (const raw of readAgentStdioLines(socket, AGENT_STDIO_OUTPUT_MAX_LINE)) {
          const frame = AgentStdioOutputSchema.parse(raw);
          if (frame.type === "error") throw new SandboxRequestError(frame.code);
          if (frame.type === "authority_renewal") {
            if (frame.accepted) sent = received = 0;
            if (renewal?.operationId === frame.operationId) renewal.answer(frame.accepted);
            continue;
          }
          if (frame.type === "relay" || frame.type === "mcp_request" || frame.type === "auth_status" ||
              frame.type === "model_request" || frame.type === "model_cancel" || frame.type === "model_ack") {
            yield frame;
            continue;
          }
          if (frame.type === "exit") {
            yield frame;
            return;
          }
          const bytes = Buffer.from(frame.data, "base64");
          received += bytes.length;
          if (bytes.length > AGENT_STDIO_MAX_CHUNK || received > AGENT_STDIO_MAX_BYTES) throw new AgentStdioError("output_limit");
          if (frame.type === "stdout") observeUsage?.(bytes);
          yield frame;
        }
        throw new AgentStdioError("connection_lost");
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SandboxRequestError || error instanceof AgentStdioError) throw error;
        if (socket.errored instanceof AgentStdioError) throw socket.errored;
        throw new AgentStdioError(socket.errored ? "connection_lost" : "invalid_output");
      } finally {
        reportUsage();
        stop();
      }
    };
    return {
      events: events(),
      async writeStdin(data) {
        if (stdinClosed || data.length > AGENT_STDIO_MAX_CHUNK || sent + data.length > AGENT_STDIO_MAX_BYTES) throw new SandboxRequestError("invalid_request");
        if (!data.length) return;
        sent += data.length;
        await send({ type: "stdin", data: Buffer.from(data).toString("base64") });
      },
      answerRelay: (response) => send(response),
      // An older computer rejects any model reply header beyond the type and retry delay, which would end the session.
      answerModel: (response) => send(readsPlanUsage || response.type !== "model_head" ? response : {
        ...response, headers: Object.fromEntries(Object.entries(response.headers).filter(([name]) => name === "content-type" || name === "retry-after")),
      }),
      ...(supportsRenewal ? {
        renewAuthority: (authority: SandboxAuthority) => new Promise<boolean>((resolve, reject) => {
          if (renewal || socket.destroyed || socket.writableEnded || signal.aborted) {
            reject(new AgentStdioError("connection_lost"));
            return;
          }
          const clear = () => { clearTimeout(timer); renewal = undefined; };
          const fail = () => { clear(); reject(new AgentStdioError("connection_lost")); };
          const timer = setTimeout(fail, AGENT_STDIO_RENEWAL_ACK_MS);
          renewal = { operationId: authority.operationId, fail, answer: (accepted) => { clear(); resolve(accepted); } };
          void send({ type: "renew_authority", authority, signature: signAuthority(token, authority) }).catch(() => {
            if (renewal?.operationId === authority.operationId) fail();
          });
        }),
      } : {}),
      async closeStdin() {
        if (stdinClosed) return;
        stdinClosed = true;
        await send({ type: "eof" });
      },
      stop: end,
    };
  }

  listFiles(computer: ComputerRef, path: string, _permit: unknown, context: SandboxContext) {
    return this.call(computer, "/files/list", { path }, ListResponseSchema, context);
  }

  async verifyNativePath(computer: ComputerRef, path: string, allowMissing: boolean, context: SandboxContext): Promise<void> {
    await this.call(computer, "/files/verify-native-path", { path, allowMissing }, VerifyNativePathResponseSchema, context);
  }

  readFile(computer: ComputerRef, path: string, options: { maxBytes: number }, _permit: unknown, context: SandboxContext) {
    return this.call(computer, "/files/read", { path, maxBytes: options.maxBytes }, ReadResponseSchema, context);
  }

  writeFile(computer: ComputerRef, file: { path: string; content: string; append: boolean }, _permit: unknown, context: SandboxContext) {
    return this.call(computer, "/files/write", { path: file.path, content: file.content, append: file.append }, WriteResponseSchema, context);
  }

  async fetchVisualMedia(computer: ComputerRef, input: { url: string; kind: VisualMediaKind; maxBytes: number }, _permit: unknown, context: SandboxContext) {
    const response = await this.computerRequest(computer, "/media/fetch", input, context);
    if (!response.ok) return this.refusal(response);
    if (!response.body) throw new SandboxUnavailableError();
    return response.body;
  }

  async readFileBytes(computer: ComputerRef, path: string, { maxBytes }: { maxBytes: number }, _permit: unknown, context: SandboxContext) {
    const idle = fileTransferIdle(context.signal);
    try {
      this.keepFileTransferAlive(computer, context);
      const response = await this.computerRequest(computer, "/files/read-raw", { path, maxBytes }, { ...context, signal: idle.signal });
      if (!response.ok) return this.refusal(response);
      const length = response.headers.get("content-length");
      const sizeBytes = Number(length);
      if (!length || !/^\d+$/.test(length) || !Number.isSafeInteger(sizeBytes) || sizeBytes > maxBytes || !response.body) {
        await response.body?.cancel();
        throw new SandboxUnavailableError();
      }
      const reader = response.body.getReader();
      const abort = () => { void reader.cancel(idle.signal.reason).catch(() => {}); };
      idle.signal.addEventListener("abort", abort, { once: true });
      const cleanup = () => {
        idle.signal.removeEventListener("abort", abort);
        idle.close();
        reader.releaseLock();
      };
      return { sizeBytes, stream: new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            idle.signal.throwIfAborted();
            if (done) { cleanup(); controller.close(); }
            else { idle.progress(); controller.enqueue(value); }
          } catch (error) {
            cleanup();
            controller.error(error);
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); } finally { cleanup(); }
        },
      }) };
    } catch (error) {
      idle.close();
      throw error;
    }
  }

  private keepFileTransferAlive(computer: ComputerRef, context: SandboxContext) {
    const transferId = context.authority.operationId;
    context.keepFileTransferAlive?.(async (authority) => {
      const response = await this.computerRequest(computer, "/files/renew", { transferId }, { ...context, authority }, 5000);
      await response.body?.cancel();
      return response.ok;
    }, () => {});
  }

  async writeFileBytes(computer: ComputerRef, file: { path: string; bytes: AsyncIterable<Uint8Array>; sizeBytes: number }, _permit: unknown, context: SandboxContext) {
    if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) throw new SandboxRequestError("invalid_request");
    const ensured = this.known(computer);
    const url = `http://${ensured.endpoint.host}:${ensured.endpoint.port}/files/write-raw`;
    const idle = fileTransferIdle(context.signal);
    const source = async function* () {
      for await (const bytes of file.bytes) {
        idle.progress();
        yield bytes;
      }
    };
    this.keepFileTransferAlive(computer, context);
    let response: Response;
    try {
      const request: RequestInit & { duplex?: "half" } = {
        method: "POST",
        headers: {
          authorization: `Bearer ${ensured.token}`,
          "content-type": "application/octet-stream",
          "content-length": String(file.sizeBytes),
          "x-ownbot-authority": Buffer.from(JSON.stringify(context.authority)).toString("base64url"),
          "x-ownbot-signature": signAuthority(ensured.token, context.authority),
          "x-ownbot-path": encodeURIComponent(file.path),
        },
        ...(file.sizeBytes ? { body: Readable.toWeb(Readable.from(source(), { objectMode: false })) as ReadableStream<Uint8Array<ArrayBuffer>>, duplex: "half" as const } : {}),
        signal: idle.signal,
        redirect: "error",
      };
      response = await this.computerFetch(url, request);
    } catch {
      context.signal.throwIfAborted();
      throw new SandboxUnavailableError();
    } finally {
      idle.close();
    }
    if (!response.ok) return this.refusal(response);
    const parsed = WriteResponseSchema.safeParse(this.json(await readBounded(response, 4096)));
    if (!parsed.success || parsed.data.bytes !== file.sizeBytes) throw new SandboxUnavailableError();
    return parsed.data;
  }

}
