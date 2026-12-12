import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import type { MessagingSendResult, MessagingSurface, MessagingVerification } from "@ownbot/adapter-kit";
import { MessagingInboundSchema, type MessagingCredential, type MessagingProvider } from "@ownbot/adapter-kit";
import { checkEndpointUrl, parseAllowedOrigins } from "./endpoint-url.ts";
import { createGuardedFetch, type GuardedFetchInit } from "./guarded-fetch.ts";

export interface MessagingSettings {
  slackUrl?: string;
  teams?: { jwksUrl: string; tokenUrl: string; serviceUrls: ReadonlySet<string> };
  origins: ReadonlySet<string>;
  privateOrigins: ReadonlySet<string>;
}

export function parseMessagingSettings(source: Record<string, string | undefined>): MessagingSettings {
  const empty: MessagingSettings = { origins: new Set(), privateOrigins: new Set() };
  if (source.MESSAGING_ENABLED && source.MESSAGING_ENABLED !== "0" && source.MESSAGING_ENABLED !== "1") throw new Error("MESSAGING_ENABLED must be 0 or 1");
  if (source.MESSAGING_ENABLED !== "1") return empty;
  let privateOrigins: ReadonlySet<string>;
  try { privateOrigins = parseAllowedOrigins(source.MESSAGING_PRIVATE_ORIGINS, "MESSAGING_PRIVATE_ORIGINS"); }
  catch { throw new Error("MESSAGING_PRIVATE_ORIGINS is invalid"); }
  const origins = new Set<string>();
  const endpoint = (raw: string | undefined, name: string, base = false) => {
    if (!raw) throw new Error(`${name} is required`);
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error(`${name} is invalid`); }
    const checked = checkEndpointUrl(raw, new Set([url.origin]));
    if (!checked.ok || url.search || (url.protocol !== "https:" && !privateOrigins.has(url.origin))) throw new Error(`${name} is invalid`);
    if (base && !url.pathname.endsWith("/")) url.pathname += "/";
    origins.add(url.origin); return url.href;
  };
  const slackUrl = source.MESSAGING_SLACK_API_URL ? endpoint(source.MESSAGING_SLACK_API_URL, "MESSAGING_SLACK_API_URL") : undefined;
  const hasTeams = !!(source.MESSAGING_TEAMS_JWKS_URL || source.MESSAGING_TEAMS_TOKEN_URL || source.MESSAGING_TEAMS_SERVICE_URLS);
  const teams = hasTeams ? {
    jwksUrl: endpoint(source.MESSAGING_TEAMS_JWKS_URL, "MESSAGING_TEAMS_JWKS_URL"),
    tokenUrl: endpoint(source.MESSAGING_TEAMS_TOKEN_URL, "MESSAGING_TEAMS_TOKEN_URL"),
    serviceUrls: new Set((source.MESSAGING_TEAMS_SERVICE_URLS ?? "").split(",").map((value) => value.trim()).filter(Boolean).map((value) => endpoint(value, "MESSAGING_TEAMS_SERVICE_URLS", true))),
  } : undefined;
  if (teams && !teams.serviceUrls.size) throw new Error("MESSAGING_TEAMS_SERVICE_URLS is required");
  if (!slackUrl && !teams) throw new Error("MESSAGING_ENABLED requires a configured provider");
  if ([...privateOrigins].some((origin) => !origins.has(origin))) throw new Error("MESSAGING_PRIVATE_ORIGINS must be configured provider origins");
  return { slackUrl, teams, origins, privateOrigins };
}

export class MessagingVerificationError extends Error {
  constructor() { super("Messaging request verification failed"); this.name = "MessagingVerificationError"; }
}
const object = z.record(z.unknown());
const text = z.string().min(1).max(1024);
const jwksSchema = z.object({ keys: z.array(z.unknown()).min(1).max(100) });
const keySchema = z.object({ kty: z.literal("RSA"), kid: text, n: z.string().min(1).max(2048), e: z.string().min(1).max(20), alg: z.literal("RS256").optional(), use: z.literal("sig").optional(), endorsements: z.array(z.string()).max(100) });
const permanentSlackErrors = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "missing_scope", "channel_not_found", "not_in_channel", "no_permission", "is_archived", "invalid_arguments", "invalid_arg_name", "no_text"]);
const retry = (response?: Response): MessagingSendResult => ({ status: "retry", retryAfterMs: Math.min(300_000, Math.max(1000, Number(response?.headers.get("retry-after") ?? "1") * 1000 || 1000)) });

/** Provider adapters follow rakazo's MessagingSurface; verification is independent of routing/DB. */
export function createMessagingSurface(settings: MessagingSettings, options: { now?: () => Date } = {}): MessagingSurface {
  const now = () => options.now?.() ?? new Date();
  const platforms: MessagingProvider[] = [...(settings.slackUrl ? ["slack" as const] : []), ...(settings.teams ? ["teams" as const] : [])];
  const call = (url: string, init: GuardedFetchInit = {}, onSent?: () => void) => {
    const checked = checkEndpointUrl(url, settings.origins);
    if (!checked.ok) throw new MessagingVerificationError();
    return createGuardedFetch({ allowPrivate: settings.privateOrigins.has(new URL(url).origin), connectTimeoutMs: 5000, idleTimeoutMs: 5000, maxBodyBytes: 131_072, onRequestSent: onSent })(url, { ...init, redirect: "error" });
  };
  let keys: { resolve: ReturnType<typeof createLocalJWKSet>; at: number } | undefined;
  let fetching: Promise<ReturnType<typeof createLocalJWKSet>> | undefined;
  const keySet = async (refresh = false) => {
    const age = keys ? now().getTime() - keys.at : Infinity;
    if (keys && age < 3_600_000 && (!refresh || age < 60_000)) return keys.resolve;
    return fetching ??= (async () => {
      const response = await call(settings.teams!.jwksUrl, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new MessagingVerificationError();
      const parsed = jwksSchema.parse(await response.json());
      const endorsed = parsed.keys.flatMap((raw) => { const key = keySchema.safeParse(raw); return key.success && key.data.endorsements.includes("msteams") ? [key.data] : []; }).map(({ endorsements: _endorsements, ...key }) => key);
      if (!endorsed.length) throw new MessagingVerificationError();
      const resolve = createLocalJWKSet({ keys: endorsed }); keys = { resolve, at: now().getTime() }; return resolve;
    })().finally(() => { fetching = undefined; });
  };
  const verifySlack = (headers: Headers, body: Uint8Array, credential: Extract<MessagingCredential, { provider: "slack" }>): MessagingVerification => {
    const timestamp = headers.get("x-slack-request-timestamp"); const signature = headers.get("x-slack-signature");
    if (!timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(now().getTime() - Number(timestamp) * 1000) > 300_000 || !signature || !/^v0=[a-f0-9]{64}$/.test(signature)) throw new MessagingVerificationError();
    const expected = createHmac("sha256", credential.signingSecret).update(`v0:${timestamp}:`).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"))) throw new MessagingVerificationError();
    const payload = object.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    if (payload.type === "url_verification") return { kind: "challenge", challenge: z.string().min(1).max(4096).parse(payload.challenge) };
    if (payload.type !== "event_callback") return { kind: "ignored" };
    const event = object.parse(payload.event);
    if ((event.type !== "message" && event.type !== "app_mention") || event.bot_id || event.subtype) return { kind: "ignored" };
    if (typeof event.text !== "string" || !event.text.trim()) return { kind: "ignored" };
    const channelId = text.parse(event.channel).trim();
    let conversationKind = "unknown";
    if (event.channel_type === "im" || event.channel_type === "mpim" || channelId.startsWith("D")) {
      conversationKind = "direct";
    } else if (event.channel_type === "channel" || event.channel_type === "group" ||
      (event.channel_type === undefined && channelId.startsWith("C"))) {
      conversationKind = "channel";
    }
    return { kind: "message", message: MessagingInboundSchema.parse({ provider: "slack", workspaceId: payload.team_id, channelId, senderId: event.user, eventId: payload.event_id, messageId: event.ts, conversationId: event.thread_ts ?? event.ts, conversationKind, text: event.text }) };
  };
  const verifyTeams = async (headers: Headers, body: Uint8Array, credential: Extract<MessagingCredential, { provider: "teams" }>): Promise<MessagingVerification> => {
    const authorization = headers.get("authorization");
    if (!authorization?.startsWith("Bearer ") || authorization.length > 16_384) throw new MessagingVerificationError();
    const activity = object.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    if (activity.channelId !== "msteams" || typeof activity.serviceUrl !== "string") throw new MessagingVerificationError();
    const token = authorization.slice(7);
    const verify = async (refresh: boolean) => jwtVerify(token, await keySet(refresh), { issuer: "https://api.botframework.com", audience: credential.appId, algorithms: ["RS256"], requiredClaims: ["exp", "nbf", "serviceurl"], clockTolerance: 300, currentDate: now() });
    let verified;
    try { verified = await verify(false); }
    catch (error) { if (!(error instanceof errors.JWKSNoMatchingKey)) throw error; verified = await verify(true); }
    if (verified.payload.serviceurl !== activity.serviceUrl) throw new MessagingVerificationError();
    const service = new URL(activity.serviceUrl); if (!service.pathname.endsWith("/")) service.pathname += "/";
    if (!settings.teams!.serviceUrls.has(service.href)) throw new MessagingVerificationError();
    if (activity.type !== "message") return { kind: "ignored" };
    const from = object.parse(activity.from); const recipient = object.parse(activity.recipient);
    if (from.id === recipient.id || from.role === "bot") return { kind: "ignored" };
    if (typeof activity.text !== "string" || !activity.text.trim()) return { kind: "ignored" };
    const channelData = object.parse(activity.channelData); const tenant = object.parse(channelData.tenant); const conversation = object.parse(activity.conversation);
    let conversationKind = "unknown";
    if (conversation.conversationType === "personal" || conversation.conversationType === "groupChat") {
      conversationKind = "direct";
    } else if (conversation.conversationType === "channel") {
      conversationKind = "channel";
    }
    return { kind: "message", message: MessagingInboundSchema.parse({ provider: "teams", workspaceId: z.string().uuid().parse(tenant.id).toLowerCase(), channelId: conversation.id, senderId: z.string().uuid().parse(from.aadObjectId).toLowerCase(), eventId: activity.id, messageId: activity.id, conversationId: conversation.id, conversationKind, text: activity.text, serviceUrl: service.href }) };
  };
  const tokens = new Map<string, { value: string; until: number }>();
  const teamsToken = async (credential: Extract<MessagingCredential, { provider: "teams" }>, signal: AbortSignal): Promise<string | MessagingSendResult> => {
    const key = createHash("sha256").update(JSON.stringify(credential)).digest("hex");
    const cached = tokens.get(key); if (cached && cached.until > now().getTime()) return cached.value;
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: credential.appId, client_secret: credential.clientSecret, scope: "https://api.botframework.com/.default" }).toString();
    const response = await call(settings.teams!.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal });
    if (!response.ok) return response.status === 429 || response.status >= 500 ? retry(response) : { status: "failed" };
    const token = z.object({ access_token: z.string().min(1).max(16_384), expires_in: z.number().int().positive().max(86_400) }).parse(await response.json());
    if (tokens.size >= 100) tokens.clear();
    tokens.set(key, { value: token.access_token, until: now().getTime() + Math.max(0, Math.min(3600, token.expires_in) - 60) * 1000 });
    return token.access_token;
  };
  return {
    platforms: () => platforms,
    async verify(provider, request, credential) {
      try {
        if (!platforms.includes(provider) || credential.provider !== provider) throw new MessagingVerificationError();
        return credential.provider === "slack" ? verifySlack(request.headers, request.body, credential) : await verifyTeams(request.headers, request.body, credential);
      } catch { throw new MessagingVerificationError(); }
    },
    async sendToThread(request) {
      if (!platforms.includes(request.provider) || request.credential.provider !== request.provider) return { status: "failed" };
      let sent = false;
      let url: string; let body: string; let authorization: string;
      if (request.credential.provider === "slack") {
        url = settings.slackUrl!; authorization = `Bearer ${request.credential.botToken}`;
        const escaped = Array.from(request.text).slice(0, 4000).join("").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        body = JSON.stringify({ channel: request.destination.channelId, thread_ts: request.destination.conversationId, text: escaped, client_msg_id: request.clientMessageId, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false });
      } else {
        if (!request.destination.serviceUrl || !settings.teams!.serviceUrls.has(request.destination.serviceUrl)) return { status: "failed" };
        try { const token = await teamsToken(request.credential, request.signal); if (typeof token !== "string") return token; authorization = `Bearer ${token}`; }
        catch { return retry(); }
        url = new URL(`v3/conversations/${encodeURIComponent(request.destination.channelId)}/activities/${encodeURIComponent(request.destination.messageId)}`, request.destination.serviceUrl).href;
        body = JSON.stringify({ type: "message", text: request.text.slice(0, 4000), textFormat: "plain", replyToId: request.destination.messageId });
      }
      if (request.signal.aborted || !await request.authorize()) return { status: "cancelled" };
      try {
        const response = await call(url, { method: "POST", headers: { authorization, "content-type": "application/json" }, body, signal: request.signal }, () => { sent = true; });
        if (response.status === 429) return retry(response);
        if (response.status >= 500) return { status: "uncertain" };
        if (!response.ok) return { status: "failed" };
        const result = object.parse(await response.json());
        if (request.provider === "slack" && result.ok !== true) {
          if (result.error === "ratelimited" || result.error === "rate_limited") return retry(response);
          return typeof result.error === "string" && permanentSlackErrors.has(result.error) ? { status: "failed" } : { status: "uncertain" };
        }
        const id = request.provider === "slack" ? result.ts : result.id;
        return typeof id === "string" && id.length > 0 ? { status: "sent", externalId: id.slice(0, 1024) } : { status: "uncertain" };
      } catch { return sent ? { status: "uncertain" } : retry(); }
    },
  };
}
