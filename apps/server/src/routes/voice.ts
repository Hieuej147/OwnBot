import { Hono, type Context } from "hono";
import {
  RunIdSchema, VOICE_MAX_RECORDING_MS, VOICE_MAX_UPLOAD_BYTES, VOICE_SAMPLE_RATE, VoiceSettingsBodySchema, VoiceSpeakBodySchema,
} from "@ownbot/contracts";
import type { VoiceClip } from "@ownbot/adapter-kit";
import { RequestError } from "../http/errors.ts";
import { limitRequestBody } from "../http/request-body-limit.ts";
import { logEvent } from "../logging/context.ts";
import { type VoiceService, voiceAudioDuration } from "../services/voice.ts";
import { requireAdmin } from "./admin-guard.ts";
import { parseBody } from "./bots.ts";

function speech({ bytes, mimeType }: VoiceClip, started: number): Response {
  logEvent({ event: "voice.completed", status: 200, bytes: bytes.byteLength, durationMs: Math.round(performance.now() - started) });
  return new Response(bytes, { headers: { "Content-Type": mimeType, "Cache-Control": "no-store" } });
}

export function voiceRoutes(service: VoiceService) {
  const app = new Hono();
  const authorize = (c: Context) => {
    const botId = RunIdSchema.safeParse(c.req.param("botId"));
    const threadId = RunIdSchema.optional().safeParse(c.req.query("threadId"));
    if (!botId.success || !threadId.success) throw new RequestError("not_found");
    return service.forBot(c.get("actorId"), botId.data, threadId.data);
  };
  app.get("/status", async (c) => c.json(await service.status()));
  app.post("/:botId/transcribe", async (c) => {
    const { provider } = await authorize(c);
    if (c.req.header("content-type")?.trim().toLowerCase() !== "audio/wav") throw new RequestError("invalid_voice_audio");
    const maxWavBytes = 44 + VOICE_MAX_RECORDING_MS / 1000 * VOICE_SAMPLE_RATE * 2;
    const request = await limitRequestBody(c.req.raw, Math.min(VOICE_MAX_UPLOAD_BYTES, maxWavBytes));
    const audio = new Uint8Array(await request.arrayBuffer());
    const durationMs = voiceAudioDuration(audio);
    const result = await provider.transcribe(audio, c.req.raw.signal);
    logEvent({ event: "voice.completed", status: 200, bytes: audio.byteLength, durationMs: Math.round(durationMs) });
    return c.json(result, 200, { "Cache-Control": "no-store" });
  });
  app.post("/:botId/speak", async (c) => {
    const started = performance.now();
    const { provider, voice } = await authorize(c);
    c.req.raw = await limitRequestBody(c.req.raw, 16 * 1024);
    const { text } = await parseBody(c, VoiceSpeakBodySchema);
    return speech(await provider.synthesize(text, voice, c.req.raw.signal), started);
  });
  return app;
}

export function voiceSettingsRoutes(service: VoiceService) {
  const app = new Hono();
  app.get("/", async (c) => { requireAdmin(c); return c.json(await service.settings()); });
  app.put("/", async (c) => { requireAdmin(c); return c.json(await service.save(await parseBody(c, VoiceSettingsBodySchema))); });
  app.post("/test", async (c) => {
    const started = performance.now();
    requireAdmin(c);
    return speech(await service.test(await parseBody(c, VoiceSettingsBodySchema), c.req.raw.signal), started);
  });
  app.delete("/", async (c) => {
    requireAdmin(c);
    await service.remove();
    return c.body(null, 204);
  });
  return app;
}
