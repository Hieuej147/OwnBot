import { createServer as createTlsServer, type ServerOptions as TlsServerOptions } from "node:https";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ANTHROPIC_GATEWAY_ORIGIN, OPENAI_GATEWAY_ORIGIN, PI_GATEWAY_UPSTREAMS, GATEWAY_SIGN_IN_BODY_MAX_BYTES, GatewaySignInCommandSchema, ProviderModelsSchema, INCEPTION_MODELS, CODEX_GATEWAY_ACCOUNT_ID, GatewayModelIdSchema, GatewayModelLaunchProviderSchema, MISTRAL_GATEWAY_MODEL, MODEL_REQUEST_HEADERS, modelResponseHeaders, MODEL_REQUEST_MAX_BYTES, ModelGatewayProviderSchema, ModelGatewayModeSchema, PersonalGatewayProviderSchema, OwnerSubscriptionProviderSchema, type ModelGatewayProvider, type ModelGatewayMode, type PiGatewayBackend } from "@ownbot/contracts";
import { PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import { ProviderUsageQuotaError, type OwnerProviderRunScope } from "@ownbot/db";
import { verifyModelCapability, verifyModelGatewayServiceToken, verifyPersonalCatalogCapability } from "@ownbot/runner/executor/model-gateway.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { kimiOAuth, type ownerCredentials, type personalCredentials } from "./credentials.ts";
import type { createGatewaySignIn } from "./gateway-sign-in.ts";

type Credentials = ReturnType<typeof ownerCredentials>;
const chatgpt = "https://chatgpt.com";
const gemini = "https://generativelanguage.googleapis.com";
const GEMINI_MODELS_PATH = "/v1beta/models";

export function gatewayCatalogPath(provider: ModelGatewayProvider, mode: ModelGatewayMode) {
  if (provider === "antigravity") return GEMINI_MODELS_PATH;
  if (provider === "codex" && usesSubscription(mode)) return "/backend-api/codex/models?client_version=0.160.1";
  return "/v1/models";
}

const OWNER_CHAT_UPSTREAMS = {
  kimi: "https://api.kimi.com/coding/v1",
  mistral: PI_GATEWAY_UPSTREAMS.mistral,
};

// Vibe's own default alias (it sends the API model mistral-vibe-cli-latest); /v1/models does not list it.
const VIBE_BUILT_IN_MODEL = { id: MISTRAL_GATEWAY_MODEL, name: "Mistral Medium 3.5", efforts: [] };
// Models a Copilot BYOK run can drive: OpenAI text models, not audio, realtime, image or embedding ones.
const OPENAI_CHAT_MODEL = /^(?:gpt-|o\d|codex-|chatgpt-)/;
const OPENAI_NON_CHAT_MODEL = /(?:audio|realtime|transcribe|tts|image|search|embedding|instruct|moderation)/;

/** Whether a Kimi Code, Mistral or OpenAI (Copilot BYOK) /v1/models row is a chat model the CLI can use. */
function gatewayCatalogRow(provider: ModelGatewayProvider, item: unknown) {
  if (!item || typeof item !== "object") return false;
  const row = item as { id?: unknown; capabilities?: { completion_chat?: unknown; function_calling?: unknown }; deprecation?: unknown };
  if (provider === "mistral") {
    const retired = typeof row.deprecation === "string" && Date.parse(row.deprecation) <= Date.now();
    return row.capabilities?.completion_chat === true && row.capabilities.function_calling === true && !retired;
  }
  if (provider === "copilot") return typeof row.id === "string" && OPENAI_CHAT_MODEL.test(row.id) && !OPENAI_NON_CHAT_MODEL.test(row.id);
  return true;
}

function geminiRoute(method: string, pathname: string, query: URLSearchParams) {
  if (method === "GET" && pathname === GEMINI_MODELS_PATH) {
    if ([...query].some(([name, value]) => query.getAll(name).length !== 1 || !(
      (name === "pageSize" && /^(?:[1-9]\d{0,2}|1000)$/.test(value)) ||
      (name === "pageToken" && /^[A-Za-z0-9_+=\/-]{1,512}$/.test(value))
    ))) return;
  } else {
    const action = /^\/v1beta\/models\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}:(generateContent|streamGenerateContent)$/.exec(pathname)?.[1];
    if (method !== "POST" || !action) return;
    if (query.size && (action !== "streamGenerateContent" || query.size !== 1 || query.get("alt") !== "sse")) return;
  }

  const url = new URL(pathname, gemini);
  url.search = query.toString();
  return url;
}

function usesSubscription(mode: ModelGatewayMode) {
  return mode === "owner_subscription" || mode === "personal_gateway";
}

export function upstreamRoute(provider: ModelGatewayProvider, mode: ModelGatewayMode, method: string, path: string, piBackend?: PiGatewayBackend) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("#")) return;
  const split = path.indexOf("?");
  const pathname = split < 0 ? path : path.slice(0, split);
  const query = new URLSearchParams(split < 0 ? "" : path.slice(split + 1));
  if (mode === "personal_gateway" && !PersonalGatewayProviderSchema.safeParse(provider).success) return;
  if (mode === "owner_subscription" && !OwnerSubscriptionProviderSchema.safeParse(provider).success) return;
  if (provider === "antigravity") return geminiRoute(method, pathname, query);
  if (provider === "copilot") {
    if ((method === "POST" && path === "/v1/responses") || (method === "GET" && path === "/v1/models")) return new URL(path, OPENAI_GATEWAY_ORIGIN);
    return;
  }
  let origin: string;
  if (provider === "claude" || (provider === "pi" && piBackend === "anthropic")) {
    if ((mode === "shared" || provider === "pi") && method === "GET" && pathname === "/v1/models" && !query.size) return new URL(pathname, ANTHROPIC_GATEWAY_ORIGIN);
    if (method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(pathname)) return;
    if ([...query].some(([name, value]) => name !== "beta" || value !== "true")) return;
    origin = ANTHROPIC_GATEWAY_ORIGIN;
  } else if (provider === "codex" && usesSubscription(mode)) {
    if (!(method === "POST" && pathname === "/backend-api/codex/responses") &&
        !(method === "GET" && ["/backend-api/wham/accounts/check", "/backend-api/wham/settings/user", "/backend-api/codex/models"].includes(pathname))) return;
    if ([...query].some(([name, value]) => name !== "client_version" || !/^[\w.+-]{1,64}$/.test(value))) return;
    origin = chatgpt;
  } else if (provider === "codex") {
    if (!(method === "POST" && pathname === "/v1/responses") && !(method === "GET" && pathname === "/v1/models")) return;
    if (query.size) return;
    origin = OPENAI_GATEWAY_ORIGIN;
  } else if (provider === "kimi" || provider === "mistral") {
    if (mode === "shared") return;
    // Kimi CLI lists Kimi Code models at {base}/models with the same token it sends to chat.
    if (method === "GET" && path === "/v1/models") return new URL(OWNER_CHAT_UPSTREAMS[provider] + "/models");
    if (method !== "POST" || path !== "/v1/chat/completions") return;
    return new URL(OWNER_CHAT_UPSTREAMS[provider] + "/chat/completions");
  } else {
    if (query.size) return;
    const catalog = method === "GET" && pathname === "/v1/models";
    const chat = method === "POST" && pathname === "/v1/chat/completions";
    const responses = method === "POST" && pathname === "/v1/responses";
    const messages = method === "POST" && pathname === "/v1/messages";
    if (provider === "opencode") {
      if (catalog) return new URL("https://opencode.ai/inference/go/v1/models");
      if (chat || responses) return new URL("https://opencode.ai/inference/go/openai" + pathname);
      if (messages) return new URL("https://opencode.ai/inference/go/anthropic/v1/messages");
      return;
    }
    const base = provider === "pi" ? piBackend && PI_GATEWAY_UPSTREAMS[piBackend]
      : provider === "inception" ? "https://api.inceptionlabs.ai/v1"
      : provider === "deepseek" ? PI_GATEWAY_UPSTREAMS.deepseek
      : PI_GATEWAY_UPSTREAMS.openrouter;
    if (base && (catalog || chat || (responses && (provider === "openrouter" || piBackend === "openai" || piBackend === "openrouter")))) {
      return new URL(base + pathname.slice("/v1".length));
    }
    return;
  }
  return new URL(path, origin);
}

export function inferenceHeaders(provider: ModelGatewayProvider, credential: { mode: ModelGatewayMode; access: string; accountId?: string; deviceId?: string; piBackend?: PiGatewayBackend }, client: IncomingMessage["headers"], path = "") {
  const headers = new Headers();
  const anthropic = provider === "claude" || credential.piBackend === "anthropic" || (provider === "opencode" && path === "/v1/messages");
  const providerHeaders = provider === "antigravity" ? [] : anthropic
    ? ["anthropic-version", "anthropic-beta", "x-app"]
    : ["openai-beta", "originator"];
  for (const name of MODEL_REQUEST_HEADERS) {
    if (!["content-type", "accept", "user-agent", ...providerHeaders].includes(name)) continue;
    const value = client[name];
    if (typeof value === "string" && value.length <= 2048) headers.set(name, value);
  }
  if (provider === "antigravity") headers.set("x-goog-api-key", credential.access);
  else if (anthropic && !(provider === "claude" && usesSubscription(credential.mode))) {
    headers.set("x-api-key", credential.access);
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  }
  else headers.set("authorization", "Bearer " + credential.access);
  if (provider === "claude" && usesSubscription(credential.mode)) {
    const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").map((beta) => beta.trim()).filter(Boolean));
    betas.add("oauth-2025-04-20");
    headers.set("anthropic-beta", [...betas].join(","));
  }
  if (provider === "codex" && credential.accountId) headers.set("chatgpt-account-id", credential.accountId);
  if (provider === "kimi") {
    headers.set("x-msh-platform", "kimi_cli");
    headers.set("x-msh-version", kimiOAuth.version);
    if (credential.deviceId) headers.set("x-msh-device-id", credential.deviceId);
  }
  return headers;
}

/** The plan usage headers of an upstream reply, which the CLI reads to report its limit windows. */
function planUsageHeaders(headers: Headers, secrets: readonly string[]) {
  return Object.entries(modelResponseHeaders(headers)).filter(([name, value]) =>
    name !== "content-type" && name !== "retry-after" && !secrets.some((secret) => value.includes(secret)));
}

function error(response: ServerResponse, status: number, message = "Model gateway request could not be completed.") {
  if (response.headersSent) { response.destroy(); return; }
  const type = status === 429 ? "rate_limit_error" : status === 401 || status === 403 ? "authentication_error" : "api_error";
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ type: "error", error: { type, message } }));
}

async function requestBody(request: IncomingMessage, maxBytes = MODEL_REQUEST_MAX_BYTES) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const successTypes = new Set(["text/event-stream", "application/json"]);
const rejectedStatus = new Set([400, 401, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504]);

async function* sanitizedBody(body: ReadableStream<Uint8Array>, eventStream: boolean, secrets: string[], accountId?: string) {
  const input = Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
  const redact = (data: string) => {
    const value = secrets.reduce((clean, secret) =>
      clean.replaceAll(JSON.stringify(secret).slice(1, -1), "[redacted]").replaceAll(secret, "[redacted]"), data);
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
  personal?: {
    credentials: ReturnType<typeof personalCredentials>;
    authorizeCatalog(scope: NonNullable<ReturnType<typeof verifyPersonalCatalogCapability>>): Promise<boolean>;
    rejectClaudeToken?(userId: string, revision: number): Promise<unknown>;
  };
  accountSignIn?: ReturnType<typeof createGatewaySignIn>;
  fetchUpstream?: typeof fetch;
  tls?: Pick<TlsServerOptions, "key" | "cert">;
}) {
  const fetchUpstream = options.fetchUpstream ?? fetch;
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? "";
    const catalogPath = /^\/catalog\/([a-z]+)(?:\/(owner_subscription|owner_api_key|shared|personal_gateway))?(\/backend)?$/.exec(path);
    const piBackendLookup = catalogPath?.[3] === "/backend";
    const service = () => verifyModelGatewayServiceToken(options.key, options.deployment, request.headers.authorization);
    if (request.method === "POST" && path === "/accounts/sign-in") {
      const hidden = () => response.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" })
        .end('{"error":"not_found"}');
      if (!service()) { error(response, 401); return; }
      if (!options.accountSignIn) { hidden(); return; }
      const controller = new AbortController();
      response.once("close", () => controller.abort());
      const body = await requestBody(request, GATEWAY_SIGN_IN_BODY_MAX_BYTES);
      if (!body) { error(response, 413); return; }
      let raw: unknown;
      try { raw = JSON.parse(body.toString("utf8")); }
      catch { error(response, 400); return; }
      const command = GatewaySignInCommandSchema.safeParse(raw);
      if (!command.success) { error(response, 400); return; }
      const reply = await options.accountSignIn.execute(command.data, controller.signal);
      if (reply.status === 200) {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(reply.payload));
      } else if (reply.status === 204) {
        response.writeHead(204, { "cache-control": "no-store" }).end();
      } else if (reply.status === 404) {
        hidden();
      } else {
        error(response, reply.status);
      }
      return;
    }
    if (request.method === "GET" && catalogPath) {
      const personal = catalogPath[2] === "personal_gateway";
      if (piBackendLookup && (!personal || catalogPath[1] !== "pi")) { error(response, 404); return; }
      const header = request.headers.authorization;
      const claims = personal && header?.startsWith("Bearer ") &&
        verifyPersonalCatalogCapability(options.key, header.slice(7), options.deployment);
      if (personal ? !claims || claims.provider !== catalogPath[1] : !service()) { error(response, 401); return; }
      const parsed = ModelGatewayProviderSchema.safeParse(catalogPath[1]);
      if (!parsed.success) { error(response, 404); return; }
      const provider = parsed.data;
      const mode = catalogPath[2] ? ModelGatewayModeSchema.parse(catalogPath[2]) : "auto";
      const authorizeCatalog = () => claims && options.personal ? options.personal.authorizeCatalog(claims) : Promise.resolve(false);
      if (personal && !await authorizeCatalog()) { error(response, 404); return; }
      // The supervisor reads the owner Claude catalog from the CLI without credentials.
      if (!personal && provider === "claude" && mode !== "shared") { error(response, 404); return; }
      const stored = personal ? undefined : await options.credentials.discover(provider, mode);
      const credential = claims ? await options.personal?.credentials.access(claims, claims.credentialRevision)
        : stored && await options.credentials.access(provider, stored.mode, stored.revision);
      if (!credential || (personal && !await authorizeCatalog())) { error(response, 404); return; }
      if (piBackendLookup) {
        if (!credential.piBackend) { error(response, 404); return; }
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ piBackend: credential.piBackend }));
        return;
      }
      if (personal && provider === "claude") {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end('{"models":[]}');
        return;
      }
      const configured = GatewayModelLaunchProviderSchema.safeParse(provider).success;
      const target = gatewayCatalogPath(provider, credential.mode);
      const url = upstreamRoute(provider, credential.mode, "GET", target, credential.piBackend);
      if (!url) { error(response, 404); return; }
      const result = await fetchUpstream(url, {
        headers: inferenceHeaders(provider, credential, {}, target),
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!result.ok || !result.body) { await result.body?.cancel(); error(response, 502); return; }
      let json = "";
      for await (const chunk of sanitizedBody(result.body, false, [credential.access, credential.refresh ?? credential.access], credential.accountId)) json += chunk;
      if (personal && !await authorizeCatalog()) { error(response, 404); return; }
      const payload = JSON.parse(json);
      const rows: unknown = payload.models ?? payload.data;
      if (!Array.isArray(rows)) { error(response, 502); return; }
      const geminiCatalog = provider === "antigravity";
      // Vibe's built-in model stays first: bots set up before the catalog keep it.
      const builtIn = provider === "mistral" ? [VIBE_BUILT_IN_MODEL] : [];
      const seen = new Set(builtIn.map(({ id }) => id));
      const models = ProviderModelsSchema.parse({
        models: [...builtIn, ...rows.slice(0, 1000 - builtIn.length).flatMap((item) => {
          if (configured && !gatewayCatalogRow(provider, item)) return [];
          if (provider === "opencode" && item?.type && item.type !== "chat") return [];
          if (geminiCatalog && !(Array.isArray(item?.supportedGenerationMethods) && item.supportedGenerationMethods.includes("generateContent"))) return [];
          const model = geminiCatalog && typeof item?.name === "string" && item.name.startsWith("models/")
            ? item.name.slice("models/".length) : item?.slug ?? item?.id;
          if (provider === "inception" && !INCEPTION_MODELS.some(({ id }) => id === model)) return [];
          const prefix = provider === "opencode" ? "opencode-go" : credential.piBackend;
          const id = prefix && typeof model === "string" ? `${prefix}/${model}` : model;
          const name = geminiCatalog ? item?.displayName ?? model : item?.display_name ?? item?.name ?? model;
          if (typeof id !== "string" || !id || id.length > 200 || typeof name !== "string" || !name || name.length > 200) return [];
          // A Kimi, Vibe or Copilot config names the model, so its id must fit there (and list once).
          if (configured && (!GatewayModelIdSchema.safeParse(id).success || seen.has(id))) return [];
          seen.add(id);
          return [{ id, name, efforts: [] }];
        })],
      });
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(models));
      return;
    }
    const credentialPath = /^\/credential\/([a-z]+)\/(auto|owner_subscription|owner_api_key|shared)$/.exec(path);
    if (request.method === "POST" && credentialPath) {
      if (!service()) { error(response, 401); return; }
      const provider = ModelGatewayProviderSchema.safeParse(credentialPath[1]);
      if (!provider.success) { error(response, 404); return; }
      const mode = credentialPath[2] === "auto" ? "auto" : ModelGatewayModeSchema.parse(credentialPath[2]);
      const credential = await options.credentials.discover(provider.data, mode);
      if (!credential) { error(response, 404); return; }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ mode: credential.mode, revision: credential.revision, piBackend: credential.piBackend }));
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
    const personal = claims.mode === "personal_gateway";
    if (admit) {
      const available = personal ? !!options.personal
        : await options.credentials.discover(claims.provider, claims.mode).then((credential) => credential?.revision === claims.credentialRevision);
      try {
        const allowed = available && await options.authorize(claims, true);
        logEvent({ event: "model_gateway.admission", ...ids, outcome: allowed ? "allowed" : "refused" });
        if (!allowed) { error(response, 403); return; }
        response.writeHead(204).end();
      } catch (failure) {
        if (!(failure instanceof ProviderUsageQuotaError)) throw failure;
        logEvent({ event: "model_gateway.admission", ...ids, outcome: "refused" });
        error(response, 403, PROVIDER_RUN_ERROR_MESSAGES[failure.limit]);
      }
      return;
    }
    const method = request.method ?? "";
    const inferencePath = path.slice(probe ? "/probe".length : "/inference".length);
    const authorize = () => probe ? options.authorizeProbe?.(claims) ?? Promise.resolve(false) : options.authorize(claims);
    if (claims.provider !== "pi" && !upstreamRoute(claims.provider, claims.mode, method, inferencePath)) { error(response, 404); return; }
    const started = performance.now();
    const outcome = (result: "completed" | "refused" | "upstream_error" | "cancelled", status: number,
      refusal?: "run_access_lost" | "credential_unavailable" | "route_unavailable") => logEvent({
      event: "model_gateway.inference", ...ids, probe, outcome: result, status, durationMs: Math.round(performance.now() - started),
      ...(refusal ? { refusal } : {}),
    });
    if (!await authorize()) { outcome("refused", 403, "run_access_lost"); error(response, 403); return; }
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
      const personalProvider = PersonalGatewayProviderSchema.safeParse(claims.provider);
      const credential = personal
        ? personalProvider.success && typeof claims.credentialRevision === "number"
          && await options.personal?.credentials.access({ userId: claims.userId, provider: personalProvider.data }, claims.credentialRevision)
        : typeof claims.credentialRevision === "string" && await options.credentials.access(claims.provider, claims.mode, claims.credentialRevision);
      if (!credential) { outcome("refused", 403, "credential_unavailable"); error(response, 403); return; }
      if (!await authorize()) { outcome("refused", 403, "run_access_lost"); error(response, 403); return; }
      const upstream = upstreamRoute(claims.provider, claims.mode, method, inferencePath, credential.piBackend);
      if (!upstream) { outcome("refused", 404, "route_unavailable"); error(response, 404); return; }
      const headers = inferenceHeaders(claims.provider, credential, request.headers, inferencePath);
      if (claims.provider === "opencode") headers.set("x-opencode-session", claims.threadId);
      abort.signal.throwIfAborted();
      const upstreamBody = body && (credential.accountId
        ? body.toString("utf8").replaceAll(CODEX_GATEWAY_ACCOUNT_ID, credential.accountId)
        : new Uint8Array(body));
      const result = await fetchUpstream(upstream, {
        method, body: upstreamBody, headers,
        redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30 * 60_000)]),
      });
      if (personal && !await authorize()) {
        await result.body?.cancel();
        outcome("refused", 403, "run_access_lost");
        error(response, 403);
        return;
      }
      const declared = result.headers.get("content-type")?.split(";")[0] ?? "";
      // The ChatGPT Codex backend streams responses without a content-type; every Codex POST route is a stream.
      const type = declared || (method === "POST" && claims.provider === "codex" ? "text/event-stream" : "");
      const sensitive = [credential.access, credential.refresh, credential.deviceId].filter((value): value is string => Boolean(value));
      const usageHeaders = planUsageHeaders(result.headers, sensitive);
      if (!result.ok || !successTypes.has(type) || !result.body) {
        await result.body?.cancel();
        if (personal && claims.provider === "claude" && typeof claims.credentialRevision === "number" &&
          !credential.refresh && result.status === 401) {
          await options.personal?.rejectClaudeToken?.(claims.userId, claims.credentialRevision).catch(() => undefined);
        }
        const retry = result.headers.get("retry-after");
        if (retry && /^\d{1,6}$/.test(retry) && !sensitive.some((secret) => retry.includes(secret))) response.setHeader("retry-after", retry);
        // A limit reply carries the windows too, so the CLI can say when the plan resets.
        for (const [name, value] of usageHeaders) response.setHeader(name, value);
        outcome("upstream_error", result.status);
        error(response, rejectedStatus.has(result.status) ? result.status : 502);
        return;
      }
      response.writeHead(result.status, { ...Object.fromEntries(usageHeaders), "content-type": type, "cache-control": "no-store" });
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

  const limits = { requestTimeout: 30_000, headersTimeout: 5_000, maxHeaderSize: 16 * 1024 };
  const handler = (request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response).catch(() => error(response, 502));
  };
  return options.tls ? createTlsServer({ ...limits, ...options.tls }, handler) : createServer(limits, handler);
}
