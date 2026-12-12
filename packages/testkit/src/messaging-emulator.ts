import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { MessagingCredential } from "@ownbot/contracts";

export const slackCredential = { provider: "slack", signingSecret: "offline-signing-secret", botToken: "offline-bot-token" } as const;
export function slackRequest(event: Record<string, unknown>, options: { credential?: Extract<MessagingCredential, { provider: "slack" }>; now?: Date; payload?: Record<string, unknown> } = {}) {
  const body = JSON.stringify(options.payload ?? { type: "event_callback", team_id: "T1", event_id: crypto.randomUUID(), event: { type: "message", channel: "C1", user: "U1", ts: "100.1", text: "Hello", ...event } });
  const timestamp = String(Math.floor((options.now ?? new Date()).getTime() / 1000));
  const signature = createHmac("sha256", (options.credential ?? slackCredential).signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
  return { method: "POST", body, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` } };
}

export async function createMessagingEmulator() {
  const keys = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(keys.publicKey), kid: "offline-key", alg: "RS256", use: "sig", endorsements: ["msteams"] };
  const requests: { path: string; body: string; authorization?: string }[] = [];
  let mode: "ok" | "429" | "fatal" | "drop" = "ok";
  let tokenHook: (() => Promise<void>) | undefined;
  const replyWaiters = new Set<() => void>();
  const replyCount = () => requests.filter((row) => row.path === "/slack" || row.path.includes("/activities/")).length;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    requests.push({ path: req.url!, body, authorization: req.headers.authorization });
    for (const waiter of replyWaiters) waiter();
    res.setHeader("content-type", "application/json");
    if (req.url === "/keys") { res.end(JSON.stringify({ keys: [jwk] })); return; }
    if (req.url === "/token") { await tokenHook?.(); res.end(JSON.stringify({ access_token: "offline-access-token", expires_in: 3600 })); return; }
    if (mode === "drop") { req.socket.destroy(); return; }
    if (mode === "429") { res.statusCode = 429; res.setHeader("retry-after", "1"); res.end("{}"); return; }
    if (mode === "fatal") { res.end(JSON.stringify({ ok: false, error: "fatal_error" })); return; }
    res.end(JSON.stringify({ ok: true, ts: "200.1", id: "reply-1" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing emulator address");
  const origin = `http://127.0.0.1:${address.port}`;
  const appId = crypto.randomUUID(); const tenantId = crypto.randomUUID(); const senderId = crypto.randomUUID();
  const credential = { provider: "teams", appId, clientSecret: "offline-client-secret" } as const;
  return {
    origin, requests, credential, tenantId, senderId, jwk,
    settings: { MESSAGING_ENABLED: "1", MESSAGING_PRIVATE_ORIGINS: origin, MESSAGING_SLACK_API_URL: `${origin}/slack`, MESSAGING_TEAMS_JWKS_URL: `${origin}/keys`, MESSAGING_TEAMS_TOKEN_URL: `${origin}/token`, MESSAGING_TEAMS_SERVICE_URLS: `${origin}/connector/` },
    setMode(value: typeof mode) { mode = value; },
    setTokenHook(value?: () => Promise<void>) { tokenHook = value; },
    waitForReply(after = 0): Promise<void> { return new Promise((resolve) => { const check = () => { if (replyCount() > after) { replyWaiters.delete(check); resolve(); } }; replyWaiters.add(check); check(); }); },
    async teamsRequest(options: { activity?: Record<string, unknown>; claims?: Record<string, unknown>; issuer?: string; audience?: string; now?: Date } = {}) {
      const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
      const activity = { type: "message", id: crypto.randomUUID(), channelId: "msteams", serviceUrl: `${origin}/connector/`, conversation: { id: "conversation-1" }, from: { id: "sender", aadObjectId: senderId }, recipient: { id: "bot" }, channelData: { tenant: { id: tenantId } }, text: "Hello Teams", ...options.activity };
      const token = await new SignJWT({ serviceurl: activity.serviceUrl, ...options.claims }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(options.issuer ?? "https://api.botframework.com").setAudience(options.audience ?? appId).setNotBefore(now - 1).setExpirationTime(now + 300).sign(keys.privateKey);
      const body = JSON.stringify(activity);
      return { method: "POST", body, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } };
    },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
