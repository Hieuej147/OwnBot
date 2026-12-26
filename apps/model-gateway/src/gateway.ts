import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ProviderModelsSchema, CODEX_GATEWAY_ACCOUNT_ID, MODEL_REQUEST_HEADERS, MODEL_REQUEST_MAX_BYTES, OwnerGatewayProviderSchema, OwnerProviderModeSchema, type OwnerGatewayProvider, type OwnerProviderMode } from "@ownbot/contracts";
import type { OwnerProviderRunScope } from "@ownbot/db";
import { verifyModelCapability, verifyModelGatewayServiceToken } from "@ownbot/runner/executor/model-gateway.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import type { ownerCredentials } from "./credentials.ts";

type Credentials = ReturnType<typeof ownerCredentials>;
const anthro = "https://api.anthropic.com";
const chatgpt = "https://chatgpt.com";
const openai = "https://api.openai.com";

export function upstreamRoute(provider: OwnerGatewayProvider, mode: OwnerProviderMode, method: string, path: string) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("#")) return;
  const split = path.indexOf("?");
  const pathname = split < 0 ? path : path.slice(0, split);
  const query = new URLSearchParams(split < 0 ? "" : path.slice(split + 1));
  let origin: string;
  if (provider === "claude") {
    if (method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(pathname)) return;
    if ([...query].some(([name, value]) => name !== "beta" || value !== "true")) return;
    origin = anthro;
  } else if (mode === "owner_subscription") {
    if (!(method === "POST" && pathname === "/backend-api/codex/responses") &&
        !(method === "GET" && ["/backend-api/wham/accounts/check", "/backend-api/wham/settings/user", "/backend-api/codex/models"].includes(pathname))) return;
    if ([...query].some(([name, value]) => name !== "client_version" || !/^[\w.+-]{1,64}$/.test(value))) return;
    origin = chatgpt;
  } else {
    if (!(method === "POST" && pathname === "/v1/responses") && !(method === "GET" && pathname === "/v1/models")) return;
    if (query.size) return;
    origin = openai;
  }
  return new URL(path, origin);
}

export function inferenceHeaders(provider: OwnerGatewayProvider, credential: { mode: OwnerProviderMode; access: string; accountId?: string }, client: IncomingMessage["headers"]) {
  const headers = new Headers();
  const providerHeaders = provider === "claude"
    ? ["anthropic-version", "anthropic-beta", "x-app"]
    : ["openai-beta", "originator"];
  for (const name of MODEL_REQUEST_HEADERS) {
    if (!["content-type", "accept", "user-agent", ...providerHeaders].includes(name)) continue;
    const value = client[name];
    if (typeof value === "string" && value.length <= 2048) headers.set(name, value);
  }
  if (provider === "claude" && credential.mode === "owner_api_key") headers.set("x-api-key", credential.access);
  else headers.set("authorization", "Bearer " + credential.access);
  if (provider === "claude" && credential.mode === "owner_subscription") {
    const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").map((beta) => beta.trim()).filter(Boolean));
    betas.add("oauth-2025-04-20");
    headers.set("anthropic-beta", [...betas].join(","));
  }
  if (provider === "codex" && credential.accountId) headers.set("chatgpt-account-id", credential.accountId);
  return headers;
}

function error(response: ServerResponse, status: number) {
  if (response.headersSent) { response.destroy(); return; }
  const type = status === 429 ? "rate_limit_error" : status === 401 || status === 403 ? "authentication_error" : "api_error";
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ type: "error", error: { type, message: "Model gateway request could not be completed." } }));
}

async function requestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MODEL_REQUEST_MAX_BYTES) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const successTypes = new Set(["text/event-stream", "application/json"]);
const rejectedStatus = new Set([400, 401, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504]);

async function* sanitizedBody(body: ReadableStream<Uint8Array>, eventStream: boolean, secrets: string[], accountId?: string) {
  const input = Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
  const redact = (data: string) => {
    const value = secrets.reduce((clean, secret) => clean.replaceAll(secret, "[redacted]"), data);
    return accountId ? value.replaceAll(accountId, CODEX_GATEWAY_ACCOUNT_ID) : value;
  };
  let pending = "";
  input.setEncoding("utf8");
  for await (const text of input) {
    pending += text;
    if (Buffer.byteLength(pending) > 8 * 1024 * 1024) throw new Error("Upstream frame too large");
    if (!eventStream) continue;
    for (;;) {
      const separator = /\r?\n\r?\n/.exec(pending);
      if (!separator) break;
      const event = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      // Provider stream errors can contain request details even after a successful HTTP status.
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      let failed = /^event:\s*(?:error|response\.(?:failed|incomplete))\s*$/m.test(event);
      if (data && data !== "[DONE]") {
        try {
          const value = JSON.parse(data);
          failed ||= value?.type === "error" || value?.type === "response.failed" || value?.type === "response.incomplete" || Boolean(value?.error);
        } catch { throw new Error("Unexpected upstream event"); }
      }
      if (failed) {
        yield 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Provider stream failed."}}\n\n';
        return;
      }
      yield redact(event) + "\n\n";
    }
  }
  if (!eventStream && pending) yield redact(pending);
}

export function createModelGateway(options: {
  key: string; deployment: string; credentials: Credentials;
  authorize(scope: OwnerProviderRunScope, admit?: boolean): Promise<boolean>;
  authorizeProbe?(scope: OwnerProviderRunScope): Promise<boolean>;
  fetchUpstream?: typeof fetch;
}) {
  const fetchUpstream = options.fetchUpstream ?? fetch;
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? "";
    const catalogPath = /^\/catalog\/(claude|codex)$/.exec(path);
    const service = () => verifyModelGatewayServiceToken(options.key, options.deployment, request.headers.authorization);
    if (request.method === "GET" && catalogPath) {
      if (!service()) { error(response, 401); return; }
      const provider = OwnerGatewayProviderSchema.parse(catalogPath[1]);
      if (provider === "claude") {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end('{"models":[]}');
        return;
      }
      const stored = await options.credentials.discover(provider, "auto");
      const credential = stored && await options.credentials.access(provider, stored.mode, stored.revision);
      if (!credential) { error(response, 404); return; }
      const target = credential.mode === "owner_subscription"
        ? "/backend-api/codex/models?client_version=0.160.1" : "/v1/models";
      const result = await fetchUpstream(upstreamRoute(provider, credential.mode, "GET", target)!, {
        headers: inferenceHeaders(provider, credential, {}),
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!result.ok || !result.body) { await result.body?.cancel(); error(response, 502); return; }
      let json = "";
      for await (const chunk of sanitizedBody(result.body, false, [credential.access, credential.refresh ?? credential.access], credential.accountId)) json += chunk;
      const payload = JSON.parse(json);
      const rows: unknown = payload.models ?? payload.data;
      if (!Array.isArray(rows)) { error(response, 502); return; }
      const models = ProviderModelsSchema.parse({
        models: rows.slice(0, 1000).flatMap((item) => {
          const id = item?.slug ?? item?.id;
          const name = item?.display_name ?? id;
          return typeof id === "string" && id && id.length <= 200 && typeof name === "string" && name && name.length <= 200
            ? [{ id, name, efforts: [] }]
            : [];
        }),
      });
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(models));
      return;
    }
    const credentialPath = /^\/credential\/(claude|codex)\/(auto|owner_subscription|owner_api_key)$/.exec(path);
    if (request.method === "POST" && credentialPath) {
      if (!service()) { error(response, 401); return; }
      const mode = credentialPath[2] === "auto" ? "auto" : OwnerProviderModeSchema.parse(credentialPath[2]);
      const credential = await options.credentials.discover(OwnerGatewayProviderSchema.parse(credentialPath[1]), mode);
      if (!credential) { error(response, 404); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ mode: credential.mode, revision: credential.revision }));
      return;
    }
    const admit = request.method === "POST" && path === "/admit";
    const probe = path.startsWith("/probe/");
    if (!admit && !probe && !path.startsWith("/inference/")) { error(response, 404); return; }
    const header = request.headers.authorization;
    const claims = header?.startsWith("Bearer ") &&
      verifyModelCapability(options.key, header.slice(7), options.deployment, admit ? "admit" : probe ? "probe" : "inference");
    if (!claims) { error(response, 401); return; }
    // Ids and outcomes only: request and response bodies, headers and credentials never reach the log.
    const ids = { provider: claims.provider, mode: claims.mode, runId: claims.runId, botId: claims.botId };
    if (admit) {
      const allowed = await options.credentials.discover(claims.provider, claims.mode).then((credential) => credential?.revision === claims.credentialRevision) &&
        await options.authorize(claims, true);
      logEvent({ event: "model_gateway.admission", ...ids, outcome: allowed ? "allowed" : "refused" });
      if (!allowed) { error(response, 403); return; }
      response.writeHead(204).end();
      return;
    }
    const method = request.method ?? "";
    const upstream = upstreamRoute(claims.provider, claims.mode, method, path.slice(probe ? "/probe".length : "/inference".length));
    const authorize = () => probe ? options.authorizeProbe?.(claims) ?? Promise.resolve(false) : options.authorize(claims);
    if (!upstream) { error(response, 404); return; }
    const started = performance.now();
    const outcome = (result: "completed" | "refused" | "upstream_error" | "cancelled", status: number) => logEvent({
      event: "model_gateway.inference", ...ids, probe, outcome: result, status, durationMs: Math.round(performance.now() - started),
    });
    if (!await authorize()) { outcome("refused", 403); error(response, 403); return; }
    const abort = new AbortController();
    response.once("close", () => abort.abort());
    let checking = false;
    const check = setInterval(() => {
      if (checking) return;
      checking = true;
      void authorize().then((allowed) => { if (!allowed) abort.abort(); }, () => abort.abort())
        .finally(() => { checking = false; });
    }, 2_000).unref();
    try {
      const body = method === "POST" ? await requestBody(request) : undefined;
      if (method === "POST" && !body) { error(response, 413); return; }
      const credential = await options.credentials.access(claims.provider, claims.mode, claims.credentialRevision);
      if (!credential || !await authorize()) { outcome("refused", 403); error(response, 403); return; }
      abort.signal.throwIfAborted();
      const upstreamBody = body && (credential.accountId
        ? body.toString("utf8").replaceAll(CODEX_GATEWAY_ACCOUNT_ID, credential.accountId)
        : new Uint8Array(body));
      const result = await fetchUpstream(upstream, {
        method, body: upstreamBody, headers: inferenceHeaders(claims.provider, credential, request.headers),
        redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30 * 60_000)]),
      });
      const declared = result.headers.get("content-type")?.split(";")[0] ?? "";
      // The ChatGPT Codex backend streams responses without a content-type; every Codex POST route is a stream.
      const type = declared || (method === "POST" && claims.provider === "codex" ? "text/event-stream" : "");
      if (!result.ok || !successTypes.has(type) || !result.body) {
        await result.body?.cancel();
        const retry = result.headers.get("retry-after");
        if (retry && /^\d{1,6}$/.test(retry)) response.setHeader("retry-after", retry);
        outcome("upstream_error", result.status);
        error(response, rejectedStatus.has(result.status) ? result.status : 502);
        return;
      }
      response.writeHead(result.status, { "content-type": type, "cache-control": "no-store" });
      const sensitive = [credential.access, credential.refresh].filter((value): value is string => Boolean(value));
      try {
        await pipeline(sanitizedBody(result.body, type === "text/event-stream", sensitive, credential.accountId), response, { signal: abort.signal });
        outcome("completed", result.status);
      } catch (failure) {
        // The close that ends a finished response also aborts the pipeline; only an unfinished one was cancelled.
        outcome(response.writableFinished ? "completed" : "cancelled", result.status);
        throw failure;
      }
    } finally {
      clearInterval(check);
    }
  }

  return createServer({ requestTimeout: 30_000, headersTimeout: 5_000, maxHeaderSize: 16 * 1024 }, (request, response) => {
    void handle(request, response).catch(() => error(response, 502));
  });
}
