import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { ProviderTurnError } from "@ownbot/adapter-kit";
import { PROVIDER_RUN_ERROR_MESSAGES, ProviderUsageQuotaReachedSchema } from "@ownbot/contracts";
import { GatewayAccountRevisionSchema, modelResponseHeaders, ModelGatewayDeploymentSchema, PersonalGatewayProviderSchema, ProviderModelsSchema, ModelGatewayProviderSchema, ModelGatewayModeSchema, PiGatewayBackendSchema, RunLeaseSchema, type GatewaySignInCommand, type ModelGatewayProvider, type ModelGatewayMode } from "@ownbot/contracts";
import type { OwnerProviderRunScope } from "@ownbot/db";
import { z } from "zod";

export const MODEL_CAPABILITY_TTL_MS = 60_000;
const CapabilitySchema = RunLeaseSchema.extend({
  deployment: ModelGatewayDeploymentSchema,
  botId: z.string().uuid(),
  provider: ModelGatewayProviderSchema,
  mode: ModelGatewayModeSchema,
  credentialRevision: z.union([z.string().uuid(), GatewayAccountRevisionSchema]),
  generation: z.number().int().positive(),
  computerFence: z.number().int().positive(),
  sessionId: z.string().uuid(),
  action: z.enum(["admit", "inference", "probe"]),
  expiresAt: z.number().int(),
}).strict().refine((claims) => claims.mode === "personal_gateway"
  ? typeof claims.credentialRevision === "number" && PersonalGatewayProviderSchema.safeParse(claims.provider).success
  : typeof claims.credentialRevision === "string");
const PersonalCatalogSchema = z.object({
  deployment: ModelGatewayDeploymentSchema,
  action: z.literal("catalog"),
  userId: z.string().uuid(),
  provider: PersonalGatewayProviderSchema,
  mode: z.literal("personal_gateway"),
  credentialRevision: GatewayAccountRevisionSchema,
  expiresAt: z.number().int(),
}).strict();
type PersonalCatalog = z.infer<typeof PersonalCatalogSchema>;
type Capability = z.infer<typeof CapabilitySchema>;

function sign(key: string, payload: string) {
  return createHmac("sha256", key).update("ownbot.model-gateway.v1.").update(payload).digest();
}

export function modelCapability(key: string, claims: Omit<Capability, "expiresAt">, now = Date.now()) {
  return signClaims(key, claims, now);
}

function signClaims(key: string, claims: object, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ ...claims, expiresAt: now + MODEL_CAPABILITY_TTL_MS })).toString("base64url");
  return payload + "." + sign(key, payload).toString("base64url");
}

export function verifyModelCapability(key: string, value: string, deployment: string, action: Capability["action"], now = Date.now()) {
  const parsed = verifyClaims(key, value, deployment, CapabilitySchema, now);
  if (parsed?.action === action) return parsed;
}

export function verifyPersonalCatalogCapability(key: string, value: string, deployment: string, now = Date.now()) {
  return verifyClaims(key, value, deployment, PersonalCatalogSchema, now);
}

function verifyClaims<T extends { deployment: string; expiresAt: number }>(
  key: string, value: string, deployment: string, schema: z.ZodType<T>, now: number,
) {
  if (!/^[\w-]{1,2048}\.[\w-]{43}$/.test(value)) return;
  const [payload, signature] = value.split(".") as [string, string];
  const mac = Buffer.from(signature, "base64url");
  if (mac.length !== 32 || !timingSafeEqual(mac, sign(key, payload))) return;
  try {
    const parsed = schema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (parsed.deployment === deployment && parsed.expiresAt > now &&
        parsed.expiresAt <= now + MODEL_CAPABILITY_TTL_MS) return parsed;
  } catch { return; }
}

/** Host services prove themselves to the gateway's catalog and credential lookups with this token. */
export function modelGatewayServiceToken(key: string, deployment: string) {
  return createHmac("sha256", key).update("ownbot.model-gateway.service.v1.").update(deployment).digest("base64url");
}

export function verifyModelGatewayServiceToken(key: string, deployment: string, header: string | undefined) {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(modelGatewayServiceToken(key, deployment));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function modelGatewayEnabled(source = process.env): boolean {
  return source.MODEL_GATEWAY_ENABLED === "true";
}

export function modelGatewayDeployment(source = process.env) {
  return modelGatewayEnabled(source) ? source.SANDBOX_DEPLOYMENT ?? "dev" : undefined;
}

export function modelGatewaySettings(source = process.env) {
  const deployment = modelGatewayDeployment(source);
  if (deployment === undefined) return;
  const key = source.MODEL_GATEWAY_KEY;
  const socketPath = source.MODEL_GATEWAY_SOCKET ?? "/run/ownbot-model/gateway.sock";
  if (!key || Buffer.byteLength(key) < 32 || !ModelGatewayDeploymentSchema.safeParse(deployment).success || !socketPath.startsWith("/")) {
    throw new Error("Invalid model gateway configuration");
  }
  const service = source.MODEL_GATEWAY_URL;
  const caPath = source.MODEL_GATEWAY_CA_FILE;
  let url: URL | undefined;
  if (service) {
    try { url = new URL(service); } catch { throw new Error("Invalid model gateway URL"); }
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !caPath?.startsWith("/")) {
      throw new Error("Invalid model gateway TLS configuration");
    }
  }
  return { key, deployment, socketPath, url, caPath };
}

function send(settings: NonNullable<ReturnType<typeof modelGatewaySettings>>, input: { method: string; path: string; headers?: Record<string, string>; body?: Buffer; signal: AbortSignal }) {
  return new Promise<Response>((resolve, reject) => {
    const options = {
      method: input.method, path: input.path, signal: input.signal, agent: false,
      headers: { ...input.headers, ...(input.body ? { "content-length": String(input.body.length) } : {}) },
    };
    const receive = (response: import("node:http").IncomingMessage) => {
      const status = response.statusCode ?? 502;
      const single = Object.entries(response.headers).flatMap(([name, value]) => typeof value === "string" ? [[name, value] as const] : []);
      const headers = new Headers(modelResponseHeaders(single));
      resolve(new Response(status === 204 || status === 304 ? null : Readable.toWeb(response) as ReadableStream, { status, headers }));
      if (status === 204 || status === 304) response.resume();
    };
    const upstream = settings.url
      ? httpsRequest(settings.url, { ...options, ca: readFileSync(settings.caPath!) }, receive)
      : httpRequest({ ...options, socketPath: settings.socketPath }, receive);
    upstream.once("error", reject);
    upstream.end(input.body);
  });
}

/** The authenticated API forwards the current actor's account commands over the host transport. */
export async function sendGatewaySignIn(command: GatewaySignInCommand, signal: AbortSignal) {
  const settings = modelGatewaySettings();
  if (!settings) return;
  return send(settings, {
    method: "POST", path: "/accounts/sign-in", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: { authorization: "Bearer " + modelGatewayServiceToken(settings.key, settings.deployment), "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(command)),
  });
}

export async function listModelGatewayCatalog(provider: ModelGatewayProvider, mode?: ModelGatewayMode) {
  const settings = modelGatewaySettings();
  if (!settings) return;
  const response = await send(settings, {
    method: "GET", path: "/catalog/" + provider + (mode ? "/" + mode : ""), signal: AbortSignal.timeout(30_000),
    headers: { authorization: "Bearer " + modelGatewayServiceToken(settings.key, settings.deployment) },
  });
  if (!response.ok) { await response.body?.cancel(); return; }
  return ProviderModelsSchema.parse(await response.json());
}

export async function listPersonalGatewayCatalog(scope: Pick<PersonalCatalog, "userId" | "provider" | "credentialRevision">) {
  const settings = modelGatewaySettings();
  if (!settings) return;
  const token = personalCatalogToken(settings, scope);
  const response = await send(settings, {
    method: "GET", path: `/catalog/${scope.provider}/personal_gateway`, signal: AbortSignal.timeout(30_000),
    headers: { authorization: "Bearer " + token },
  });
  if (!response.ok) { await response.body?.cancel(); return; }
  return ProviderModelsSchema.parse(await response.json());
}

function personalCatalogToken(settings: NonNullable<ReturnType<typeof modelGatewaySettings>>, scope: Pick<PersonalCatalog, "userId" | "provider" | "credentialRevision">) {
  return signClaims(settings.key, { ...scope, deployment: settings.deployment, action: "catalog", mode: "personal_gateway" });
}

export type ModelGatewaySelection = Exclude<ModelGatewayMode, "personal_gateway"> | "auto" | { mode: "personal_gateway"; revision: number };

export async function openModelGateway(
  provider: ModelGatewayProvider,
  mode: ModelGatewaySelection,
  scope: Omit<OwnerProviderRunScope, "provider" | "mode" | "credentialRevision" | "deployment">,
  signal: AbortSignal,
  probe = false,
) {
  const settings = modelGatewaySettings();
  if (!settings) throw new Error("Model gateway is unavailable");
  const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const selected = typeof mode === "string" ? await (async () => {
    const discovered = await send(settings, {
      method: "POST", path: `/credential/${provider}/${mode}`, signal: setupSignal,
      headers: { authorization: "Bearer " + modelGatewayServiceToken(settings.key, settings.deployment) },
    });
    if (!discovered.ok) {
      await discovered.body?.cancel();
      throw new Error("Provider credential is unavailable");
    }
    const credential = z.object({
      mode: ModelGatewayModeSchema.exclude(["personal_gateway"]), revision: z.string().uuid(), piBackend: PiGatewayBackendSchema.optional(),
    }).parse(await discovered.json());
    if (mode !== "auto" && credential.mode !== mode) throw new Error("Owner provider credential is unavailable");
    return credential;
  })() : { ...mode, piBackend: undefined };
  let piBackend = selected.piBackend;
  if (provider === "pi" && typeof selected.revision === "number") {
    const response = await send(settings, {
      method: "GET", path: "/catalog/pi/personal_gateway/backend", signal: setupSignal,
      headers: { authorization: "Bearer " + personalCatalogToken(settings, {
        userId: scope.userId, provider, credentialRevision: selected.revision,
      }) },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Provider credential is unavailable");
    }
    piBackend = z.object({ piBackend: PiGatewayBackendSchema }).parse(await response.json()).piBackend;
  }
  const claims = { ...scope, deployment: settings.deployment, provider, mode: selected.mode, credentialRevision: selected.revision };
  if (!probe) {
    const admitted = await send(settings, {
      method: "POST", path: "/admit", signal: setupSignal,
      headers: { authorization: "Bearer " + modelCapability(settings.key, { ...claims, action: "admit" }) },
    });
    if (admitted.status === 403) {
      const failure = z.object({ error: z.object({ message: z.string() }) }).safeParse(await admitted.json().catch(() => undefined));
      const limit = failure.success && ProviderUsageQuotaReachedSchema.options.find((code) =>
        PROVIDER_RUN_ERROR_MESSAGES[code] === failure.data.error.message);
      if (limit) throw new ProviderTurnError(limit, PROVIDER_RUN_ERROR_MESSAGES[limit]);
    } else {
      await admitted.body?.cancel();
    }
    if (!admitted.ok) throw new Error("Provider access or quota is unavailable");
  }
  return {
    mode: selected.mode,
    piBackend,
    forward(request: { method: string; path: string; headers: Record<string, string>; body?: Buffer; signal: AbortSignal }) {
      return send(settings, {
        ...request, path: (probe ? "/probe" : "/inference") + request.path,
        headers: { ...request.headers, authorization: "Bearer " + modelCapability(settings.key, { ...claims, action: probe ? "probe" : "inference" }) },
      });
    },
  };
}
