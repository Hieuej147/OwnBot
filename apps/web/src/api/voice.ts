import { VoiceSettingsBodySchema, VoiceSettingsResponseSchema, VoiceStatusSchema, VoiceTranscriptSchema, VoiceSpeakBodySchema, type VoiceSettingsBody } from "@ownbot/contracts";
import { ApiError, apiFetch, apiJson, apiNoContent } from "./client";

const settings = "/api/admin/voice";
const json = (method: string, body: unknown, signal?: AbortSignal): RequestInit => ({
  method, signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

function voicePath(botId: string, method: "speak" | "transcribe", threadId?: string) {
  return `/api/voice/${encodeURIComponent(botId)}/${method}${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`;
}

async function audio(path: string, init: RequestInit): Promise<ArrayBuffer> {
  const response = await apiFetch(path, init);
  if (!response.ok) throw new ApiError("Speech request failed", response.status, await response.json().catch(() => null));
  return response.arrayBuffer();
}

export const loadVoiceStatus = async () => VoiceStatusSchema.parse(await apiJson<unknown>("/api/voice/status"));
export const loadVoiceSettings = async () => VoiceSettingsResponseSchema.parse(await apiJson<unknown>(settings)).config;
export const saveVoiceSettings = async (config: VoiceSettingsBody) =>
  VoiceSettingsResponseSchema.parse(await apiJson<unknown>(settings, json("PUT", VoiceSettingsBodySchema.parse(config)))).config;
export const testVoiceSettings = (config: VoiceSettingsBody, signal: AbortSignal) =>
  audio(settings + "/test", json("POST", VoiceSettingsBodySchema.parse(config), signal));
export const removeVoiceSettings = () => apiNoContent(settings, { method: "DELETE" });

export const transcribeVoice = async (botId: string, threadId: string | undefined, body: Blob, signal: AbortSignal) =>
  VoiceTranscriptSchema.parse(await apiJson<unknown>(voicePath(botId, "transcribe", threadId),
    { method: "POST", headers: { "content-type": "audio/wav" }, body, signal })).text;

export const speakVoice = (botId: string, threadId: string | undefined, text: string, signal: AbortSignal) =>
  audio(voicePath(botId, "speak", threadId), json("POST", VoiceSpeakBodySchema.parse({ text }), signal));
