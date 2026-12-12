import { afterAll, beforeAll, expect, test } from "vitest";
import { createMessagingSurface, parseMessagingSettings } from "@ownbot/adapters";
import type { MessagingSendRequest, MessagingSurface } from "@ownbot/adapter-kit";
import { createMessagingEmulator, slackCredential, slackRequest } from "./messaging-emulator.ts";

let emulator: Awaited<ReturnType<typeof createMessagingEmulator>>;
let surface: MessagingSurface;
beforeAll(async () => { emulator = await createMessagingEmulator(); surface = createMessagingSurface(parseMessagingSettings(emulator.settings)); });
afterAll(async () => { await emulator?.close(); });
const verifySlack = (request: ReturnType<typeof slackRequest>) => surface.verify("slack", { headers: new Headers(request.headers), body: Buffer.from(request.body) }, slackCredential);
test("messaging defaults off and requires explicit guarded endpoints", () => {
  expect(createMessagingSurface(parseMessagingSettings({})).platforms()).toEqual([]);
  expect(() => parseMessagingSettings({ MESSAGING_ENABLED: "1" })).toThrow();
  expect(() => parseMessagingSettings({ MESSAGING_ENABLED: "1", MESSAGING_SLACK_API_URL: "http://127.0.0.1/slack" })).toThrow();
  expect(() => parseMessagingSettings({ ...emulator.settings, MESSAGING_PRIVATE_ORIGINS: `${emulator.origin},http://127.0.0.1:1` })).toThrow();
});
test("Slack verifies raw bytes and freshness before parsing, handles challenge and ignores bot loops", async () => {
  expect(await verifySlack(slackRequest({}))).toMatchObject({ kind: "message", message: { workspaceId: "T1", senderId: "U1" } });
  const signed = slackRequest({}); signed.body += " "; await expect(verifySlack(signed)).rejects.toThrow();
  await expect(verifySlack(slackRequest({}, { now: new Date(Date.now() - 301_000) }))).rejects.toThrow();
  expect(await verifySlack(slackRequest({}, { payload: { type: "url_verification", challenge: "challenge-1" } }))).toEqual({ kind: "challenge", challenge: "challenge-1" });
  expect(await verifySlack(slackRequest({ bot_id: "B1" }))).toEqual({ kind: "ignored" });
  expect(await verifySlack(slackRequest({ subtype: "message_changed" }))).toEqual({ kind: "ignored" });
});
test("Teams verifies RSA JWT, issuer, audience, lifetime, serviceurl, channel and stable identities", async () => {
  const verify = async (options: Parameters<typeof emulator.teamsRequest>[0] = {}) => { const req = await emulator.teamsRequest(options); return surface.verify("teams", { headers: new Headers(req.headers), body: Buffer.from(req.body) }, emulator.credential); };
  expect(await verify()).toMatchObject({ kind: "message", message: { workspaceId: emulator.tenantId, senderId: emulator.senderId } });
  for (const options of [{ issuer: "https://evil.example" }, { audience: crypto.randomUUID() }, { now: new Date(Date.now() - 1000_000) }, { now: new Date(Date.now() + 1000_000) }, { claims: { serviceurl: "https://evil.example/" } }, { activity: { serviceUrl: "https://evil.example/" } }, { activity: { channelId: "slack" } }, { activity: { from: { id: "sender", name: "display name" } } }, { activity: { channelData: { tenant: {} } } }]) await expect(verify(options)).rejects.toThrow();
  const request = await emulator.teamsRequest(); request.headers.authorization += "x";
  await expect(surface.verify("teams", { headers: new Headers(request.headers), body: Buffer.from(request.body) }, emulator.credential)).rejects.toThrow();
  expect(await verify({ activity: { from: { id: "bot", aadObjectId: emulator.senderId } } })).toEqual({ kind: "ignored" });
});
test("Teams rejects a key without channel endorsement", async () => {
  emulator.jwk.endorsements = [];
  const isolated = createMessagingSurface(parseMessagingSettings(emulator.settings));
  const req = await emulator.teamsRequest();
  try { await expect(isolated.verify("teams", { headers: new Headers(req.headers), body: Buffer.from(req.body) }, emulator.credential)).rejects.toThrow(); }
  finally { emulator.jwk.endorsements = ["msteams"]; }
});
test("outbound adapters escape mentions, use stable reply targets, and distinguish retries from uncertain effects", async () => {
  const destination = { provider: "slack" as const, workspaceId: "T1", channelId: "C1", senderId: "U1", messageId: "100.1", conversationId: "100.1" };
  const send = () => surface.sendToThread({ provider: "slack", credential: slackCredential, destination, text: "<!everyone> & text", clientMessageId: crypto.randomUUID(), signal: AbortSignal.timeout(5000), authorize: async () => true });
  emulator.setMode("ok"); expect(await send()).toEqual({ status: "sent", externalId: "200.1" });
  expect(JSON.parse(emulator.requests.at(-1)!.body)).toMatchObject({ text: "&lt;!everyone&gt; &amp; text", mrkdwn: false, parse: "none", thread_ts: "100.1" });
  emulator.setMode("429"); expect(await send()).toEqual({ status: "retry", retryAfterMs: 1000 });
  emulator.setMode("fatal"); expect(await send()).toEqual({ status: "uncertain" });
  emulator.setMode("drop"); expect(await send()).toEqual({ status: "uncertain" });
  emulator.setMode("ok");
  expect(await surface.sendToThread({ provider: "teams", credential: emulator.credential, destination: { ...destination, provider: "teams", channelId: "conversation/1", messageId: "message/1", serviceUrl: `${emulator.origin}/connector/` }, text: "Plain reply", clientMessageId: crypto.randomUUID(), signal: AbortSignal.timeout(5000), authorize: async () => true })).toEqual({ status: "sent", externalId: "reply-1" });
  expect(emulator.requests.at(-1)!.path).toBe("/connector/v3/conversations/conversation%2F1/activities/message%2F1");
  const count = emulator.requests.length;
  expect(await surface.sendToThread({ provider: "teams", credential: emulator.credential, destination: { ...destination, provider: "teams", serviceUrl: "https://evil.example/" }, text: "No", clientMessageId: crypto.randomUUID(), signal: AbortSignal.timeout(5000), authorize: async () => true })).toEqual({ status: "failed" });
  expect(emulator.requests).toHaveLength(count);
});
test("Teams rechecks destination permission after OAuth before posting the reply", async () => {
  const isolated = createMessagingSurface(parseMessagingSettings(emulator.settings));
  let allowed = true;
  emulator.setTokenHook(async () => { allowed = false; });
  const count = emulator.requests.filter((row) => row.path.includes("/activities/")).length;
  const request: MessagingSendRequest = { provider: "teams", credential: emulator.credential, destination: { provider: "teams", workspaceId: emulator.tenantId, channelId: "conversation-1", senderId: emulator.senderId, messageId: "message-1", conversationId: "conversation-1", serviceUrl: `${emulator.origin}/connector/` }, text: "Revoked while loading token", clientMessageId: crypto.randomUUID(), signal: AbortSignal.timeout(5000), authorize: async () => allowed };
  try {
    expect(await isolated.sendToThread(request)).toEqual({ status: "cancelled" });
    expect(emulator.requests.filter((row) => row.path.includes("/activities/"))).toHaveLength(count);
  } finally { emulator.setTokenHook(); }
});
