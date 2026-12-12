import { z } from "zod";

export const REQUEST_SECRET_TOOL = "request_secret";
export const SECRET_REQUEST_TOOL = "secret_request";
export const FORGET_SECRET_TOOL = "forget_secret";
export const LIST_SECRETS_TOOL = "list_secrets";
export const VAULT_REQUEST_EVENT = "ownbot.vault.request";

export const ApiKeyNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const headerName = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const reservedHeaders = new Set(["authorization", "host", "cookie", "content-length", "accept-encoding", "connection", "transfer-encoding", "upgrade", "expect", "trailer", "te", "keep-alive"]);
function reservedApiKeyHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("proxy-") || reservedHeaders.has(lower);
}

const ApiKeyAuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bearer") }).strict(),
  z.object({ type: z.literal("header"), name: headerName.refine((name) => name.toLowerCase() === "authorization" || !reservedApiKeyHeader(name)) }).strict(),
  z.object({ type: z.literal("basic"), username: z.string().min(1).max(128).regex(/^[\x20-\x39\x3b-\x7e]+$/) }).strict(),
]);
export type ApiKeyAuth = z.infer<typeof ApiKeyAuthSchema>;

const HTTPS_AUTHORITY = /^https:\/\/([^/?#\\]+)(?:[/?#]|$)/;
export function apiKeyUrl(input: string): URL | undefined {
  if (/[\s\\\x00-\x1f\x7f]/.test(input) || input.includes("#")) return;
  const authority = HTTPS_AUTHORITY.exec(input)?.[1];
  if (!authority || authority.includes("@")) return;
  try {
    const url = new URL(input);
    if (url.origin === `https://${authority}` && url.hostname.length <= 253 && !url.hostname.endsWith(".")) return url;
  } catch {
    return;
  }
}

export const ApiKeyOriginSchema = z.string().max(2048).refine((origin) => apiKeyUrl(origin)?.origin === origin,
  "Use an exact HTTPS origin, such as https://api.example.com:8443");

export const RequestSecretArgsSchema = z.object({
  name: ApiKeyNameSchema,
  label: z.string().trim().min(1).max(120),
  origin: ApiKeyOriginSchema,
  auth: ApiKeyAuthSchema,
  replace: z.boolean().optional(),
}).strict();
const ProtectedSecretCardSchema = RequestSecretArgsSchema.pick({ name: true, label: true, origin: true, auth: true });
export type ProtectedSecretPrompt = z.infer<typeof ProtectedSecretCardSchema> & { previous?: { id: string; revision: number } };
export const SecretRequestsResponseSchema = z.object({ requests: z.array(ProtectedSecretCardSchema.extend({
  id: z.string().uuid(),
  threadId: z.string().uuid(),
  botId: z.string().uuid(),
  botName: z.string(),
  replacing: z.boolean(),
})) });
export type SecretRequestCard = z.infer<typeof SecretRequestsResponseSchema>["requests"][number];

export const ApiKeyValueSchema = z.string().min(1).max(4096).regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/);
export const AnswerSecretBodySchema = z.union([
  z.object({ value: ApiKeyValueSchema }).strict(),
  z.object({ skipped: z.literal(true) }).strict(),
]);
export type AnswerSecretBody = z.infer<typeof AnswerSecretBodySchema>;

export const VaultApiKeySchema = ProtectedSecretCardSchema.omit({ auth: true }).extend({
  id: z.string().uuid(),
  authType: z.enum(["bearer", "header", "basic"]),
  botIds: z.array(z.string().uuid()),
  createdAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable(),
});
export type VaultApiKey = z.infer<typeof VaultApiKeySchema>;
export const VaultApiKeyUpdateSchema = z.object({
  value: ApiKeyValueSchema.optional(),
  botIds: z.array(z.string().uuid().transform((id) => id.toLowerCase())).max(100).optional(),
}).strict().refine(({ value, botIds }) => value !== undefined || botIds !== undefined);
export type VaultApiKeyUpdate = z.infer<typeof VaultApiKeyUpdateSchema>;

export const ApiKeyReferenceSchema = z.object({ name: ApiKeyNameSchema }).strict();
export const API_KEY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const headerValue = z.string().max(4096).regex(/^[\x20-\x7e]*$/);
const jsonValue = z.union([z.null(), z.string(), z.number(), z.boolean(), z.array(z.unknown()), z.record(z.unknown())]);
export const SecretRequestArgsSchema = ApiKeyReferenceSchema.extend({
  url: z.string().max(4096).refine((value) => apiKeyUrl(value) !== undefined, "Use an exact HTTPS URL."),
  method: z.enum(API_KEY_METHODS),
  headers: z.record(headerName, headerValue).superRefine((headers, ctx) => {
    const names = Object.keys(headers).map((name) => name.toLowerCase());
    if (names.length > 32 || new Set(names).size !== names.length || names.some(reservedApiKeyHeader)) {
      ctx.addIssue({ code: "custom", message: "Request headers include duplicate, reserved, or too many names." });
    }
  }).optional(),
  body: z.discriminatedUnion("type", [
    z.object({ type: z.literal("json"), value: jsonValue }).strict(),
    z.object({ type: z.literal("form"), value: z.record(z.string()) }).strict(),
    z.object({ type: z.literal("text"), value: z.string().max(16_384) }).strict(),
  ]).optional(),
}).strict().refine(({ method, body }) => body === undefined || (method !== "GET" && method !== "HEAD"), "This method does not accept a body.");
export type SecretRequestArgs = z.infer<typeof SecretRequestArgsSchema>;
