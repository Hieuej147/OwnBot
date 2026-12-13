import { VoiceStatusSchema, VoiceTranscriptSchema } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostJson, HostResponseError, jsonInit } from "../api/json";

function path(botId: string, action: "speak" | "transcribe", threadId: string | undefined) {
  return `/api/voice/${encodeURIComponent(botId)}/${action}${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`;
}

export function readVoiceStatus(request: HostRequest, signal: AbortSignal) {
  return hostJson(request, "/api/voice/status", VoiceStatusSchema, { signal });
}

export async function transcribe(request: HostRequest, botId: string, threadId: string | undefined, recording: ArrayBuffer, signal: AbortSignal) {
  return (await hostJson(request, path(botId, "transcribe", threadId), VoiceTranscriptSchema,
    { method: "POST", headers: { "Content-Type": "audio/wav" }, body: recording, signal })).text;
}

export async function speak(request: HostRequest, botId: string, threadId: string | undefined, text: string, signal: AbortSignal) {
  const response = await request(path(botId, "speak", threadId), jsonInit("POST", { text }, signal));
  if (!response.ok) throw new HostResponseError(response.status);
  return response.arrayBuffer();
}

export function speechError(error: unknown) {
  if (error instanceof HostResponseError) {
    if (error.status === 429) return "Too many speech requests. Wait a moment and try again.";
    if (error.status === 409) return "Voice is off. Ask a host administrator to check Voice settings.";
    return "Could not reach the speech server. Try again.";
  }
  return "The connection to OwnBot was lost. Reconnect and try again.";
}
