import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { ProviderModelsSchema, ModelGatewayProviderSchema, ModelGatewayModeSchema, PiGatewayBackendSchema, RunLeaseSchema, type ModelGatewayProvider, type ModelGatewayMode } from "@ownbot/contracts";
import type { OwnerProviderRunScope } from "@ownbot/db";
import { z } from "zod";

export const MODEL_CAPABILITY_TTL_MS = 60_000;
const CapabilitySchema = RunLeaseSchema.extend({
  deployment: z.string().regex(/^[a-z0-9-]{1,24}$/),
  botId: z.string().uuid(),
  provider: ModelGatewayProviderSchema,
  mode: ModelGatewayModeSchema,
  credentialRevision: z.string().uuid(),
  generation: z.number().int().positive(),
  computerFence: z.number().int().positive(),
  sessionId: z.string().uuid(),
  action: z.enum(["admit", "inference", "probe"]),
  expiresAt: z.number().int(),
}).strict();
type Capability = z.infer<typeof CapabilitySchema>;

function sign(key: string, payload: string) {
  return createHmac("sha256", key).update("ownbot.model-gateway.v1.").update(payload).digest();
}

export function modelCapability(key: string, claims: Omit<Capability, "expiresAt">, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ ...claims, expiresAt: now + MODEL_CAPABILITY_TTL_MS })).toString("base64url");
  return payload + "." + sign(key, payload).toString("base64url");
}

export function verifyModelCapability(key: string, value: string, deployment: string, action: Capability["action"], now = Date.now()) {
  if (!/^[\w-]{1,2048}\.[\w-]{43}$/.test(value)) return;
  const [payload, signature] = value.split(".") as [string, string];
  const mac = Buffer.from(signature, "base64url");
  if (mac.length !== 32 || !timingSafeEqual(mac, sign(key, payload))) return;
  try {
    const parsed = CapabilitySchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    if (parsed.deployment === deployment && parsed.action === action && parsed.expiresAt > now &&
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

export function modelGatewaySettings(source = process.env) {
  if (!modelGatewayEnabled(source)) return;
  const key = source.MODEL_GATEWAY_KEY;
  const deployment = source.SANDBOX_DEPLOYMENT ?? "dev";
  const socketPath = source.MODEL_GATEWAY_SOCKET ?? "/run/ownbot-model/gateway.sock";
  if (!key || Buffer.byteLength(key) < 32 || !/^[a-z0-9-]{1,24}$/.test(deployment) || !socketPath.startsWith("/")) {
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
      const headers = new Headers();
      for (const name of ["content-type", "retry-after"]) {
        const value = response.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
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

export async function openModelGateway(
  provider: ModelGatewayProvider,
  mode: ModelGatewayMode | "auto",
  scope: Omit<OwnerProviderRunScope, "provider" | "mode" | "credentialRevision">,
  signal: AbortSignal,
  probe = false,
) {
  const settings = modelGatewaySettings();
  if (!settings) throw new Error("Model gateway is unavailable");
  const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const discovered = await send(settings, {
    method: "POST", path: `/credential/${provider}/${mode}`, signal: setupSignal,
    headers: { authorization: "Bearer " + modelGatewayServiceToken(settings.key, settings.deployment) },
  });
  if (!discovered.ok) {
    await discovered.body?.cancel();
    throw new Error("Provider credential is unavailable");
  }

  const selected = z.object({ mode: ModelGatewayModeSchema, revision: z.string().uuid(), piBackend: PiGatewayBackendSchema.optional() }).parse(await discovered.json());
  if (mode !== "auto" && selected.mode !== mode) throw new Error("Owner provider credential is unavailable");
  const claims = { ...scope, deployment: settings.deployment, provider, mode: selected.mode, credentialRevision: selected.revision };
  if (!probe) {
    const admitted = await send(settings, {
      method: "POST", path: "/admit", signal: setupSignal,
      headers: { authorization: "Bearer " + modelCapability(settings.key, { ...claims, action: "admit" }) },
    });
    await admitted.body?.cancel();
    if (!admitted.ok) throw new Error("Owner provider access or quota is unavailable");
  }
  return {
    mode: selected.mode,
    piBackend: selected.piBackend,
    forward(request: { method: string; path: string; headers: Record<string, string>; body?: Buffer; signal: AbortSignal }) {
      return send(settings, {
        ...request, path: (probe ? "/probe" : "/inference") + request.path,
        headers: { ...request.headers, authorization: "Bearer " + modelCapability(settings.key, { ...claims, action: probe ? "probe" : "inference" }) },
      });
    },
  };
}
