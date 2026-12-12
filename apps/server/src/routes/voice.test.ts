import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { guardHostResources } from "../auth/host-resources.ts";
import { mapHttpError } from "../http/errors.ts";
import { apiRequestBodyLimit } from "../http/request-body-limit.ts";
import { createRequestLimits } from "../http/request-limits.ts";
import { VoiceError, type VoiceService } from "../services/voice.ts";
import { voiceRoutes, voiceSettingsRoutes } from "./voice.ts";

const bot = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const actor = "33333333-3333-4333-8333-333333333333";

function fixture() {
  const transcribe = vi.fn(async () => ({ text: "Xin chào" }));
  const synthesize = vi.fn(async () => ({ bytes: Uint8Array.of(1), mimeType: "audio/wav" }));
  const service = {
    status: vi.fn(async () => ({ enabled: true as const, workerReady: true })),
    settings: vi.fn(async () => ({ config: null })),
    save: vi.fn(async () => ({ config: null })),
    test: vi.fn(async () => ({ bytes: Uint8Array.of(1), mimeType: "audio/wav" })),
    remove: vi.fn(async () => {}),
    forBot: vi.fn<VoiceService["forBot"]>(async (_actorId, id, thread) => {
      if (id !== bot || thread === other) throw new VoiceError("not_found");
      return { voice: "sample", provider: { transcribe, synthesize, verify: synthesize, listVoices: () => [] } };
    }),
  };
  const app = new Hono();
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped?.kind === "json") return c.json(mapped.body, mapped.status);
    throw error;
  });
  app.use("*", async (c, next) => {
    const role = c.req.header("X-Test-Role") === "admin" ? "admin" : "member";
    c.set("actor", { id: actor, email: "actor@example.test", name: null, role });
    c.set("actorId", actor);
    c.set("hostMember", role === "member");
    await next();
  });
  const guard = guardHostResources({} as Parameters<typeof guardHostResources>[0]);
  const budget = createRequestLimits();
  app.use("/api/*", (c, next) => guard(c, async () => {
    budget(c, c.get("actorId"));
    await apiRequestBodyLimit(c, next);
  }));
  app.route("/api/voice", voiceRoutes(service));
  app.route("/api/admin/voice", voiceSettingsRoutes(service));
  return { app, service, transcribe, synthesize };
}

test("exposes member voice status while keeping host configuration private", async () => {
  const { app, service } = fixture();
  await expect((await app.request("/api/voice/status")).json()).resolves.toEqual({ enabled: true, workerReady: true });
  const forbidden = await app.request("/api/admin/voice");
  expect(forbidden.status).toBe(404);
  expect(service.settings).not.toHaveBeenCalled();
  const allowed = await app.request("/api/admin/voice", { headers: { "X-Test-Role": "admin" } });
  expect(allowed.status).toBe(200);
  await expect(allowed.json()).resolves.toEqual({ config: null });
});

test("checks hidden IDs, media type and declared length before invoking transcription", async () => {
  const { app, transcribe } = fixture();
  const wav = { method: "POST", headers: { "Content-Type": "audio/wav", "Content-Length": "8000000" }, body: new Uint8Array(64) };
  for (const path of [
    "/api/voice/bad-id/transcribe", "/api/voice/" + other + "/transcribe",
    "/api/voice/" + bot + "/transcribe?threadId=bad-id", "/api/voice/" + bot + "/transcribe?threadId=" + other,
  ]) {
    const response = await app.request(path, wav);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  }
  const path = "/api/voice/" + bot + "/transcribe";
  expect((await app.request(path, { ...wav, headers: { "Content-Type": "text/plain" } })).status).toBe(400);
  expect((await app.request(path, wav)).status).toBe(413);
  expect(transcribe).not.toHaveBeenCalled();
});

test("limits voice requests per member independently of chat submission", async () => {
  const { app, service } = fixture();
  service.forBot.mockRejectedValue(new VoiceError("voice_disabled"));
  for (let index = 0; index < 30; index++) {
    expect((await app.request("/api/voice/" + bot + "/transcribe", { method: "POST" })).status).toBe(409);
  }
  const limited = await app.request("/api/voice/" + bot + "/transcribe", { method: "POST" });
  expect(limited.status).toBe(429);
  await expect(limited.json()).resolves.toEqual({ error: "rate_limit" });
  expect((await app.request("/api/voice/" + bot + "/speak", { method: "POST" })).status).toBe(409);
});
