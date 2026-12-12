import { VOICE_MAX_TEXT, VOICE_MAX_UPLOAD_BYTES, type VoiceProvider } from "@ownbot/adapter-kit";
import { checkRemoteAgentEndpoint } from "./endpoint-url.ts";
import { guardedRequest, type GuardedRequestInput } from "./guarded-http.ts";

interface VoiceConfig {
  endpoint: string;
  transcriptionModel: string;
  speechModel: string;
  voice: string;
  language: string | null;
}

export class VoiceProviderError extends Error {
  constructor(readonly code: "voice_endpoint_not_allowed" | "voice_provider_unavailable") {
    super(code);
  }
}

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_TRANSCRIPT_BYTES = 64 * 1024;
const MAX_SPEECH_BYTES = 16 * 1024 * 1024;
const SPEECH_TYPES = new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg", "audio/aac", "audio/flac"]);

export function checkVoiceEndpoint(endpoint: string, privateOrigins: ReadonlySet<string>): string {
  const url = URL.parse(endpoint);
  if (!url || endpoint.includes("?")) throw new VoiceProviderError("voice_endpoint_not_allowed");
  // A literal loopback needs no operator allowlist. Hostnames are always resolved by the guarded dial.
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname.startsWith("127.") &&
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  const result = checkRemoteAgentEndpoint(endpoint, loopback ? new Set([...privateOrigins, url.origin]) : privateOrigins);
  if (!result.ok) throw new VoiceProviderError("voice_endpoint_not_allowed");
  return result.url.replace(/\/+$/, "");
}

export function createOpenAiVoiceProvider(config: VoiceConfig, options: {
  key?: string;
  privateOrigins: ReadonlySet<string>;
  resolve?: GuardedRequestInput["resolve"];
  deadline?: () => AbortSignal;
}): VoiceProvider {
  const endpoint = checkVoiceEndpoint(config.endpoint, options.privateOrigins);
  const url = new URL(endpoint);
  const explicitlyPrivate = options.privateOrigins.has(url.origin);
  const implicitLoopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  // Resolve localhost to loopback directly. An opt-in name is still pinned and checked by guardedRequest.
  const resolve = url.hostname === "localhost" && !explicitlyPrivate
    ? async () => [{ address: "127.0.0.1", family: 4 }]
    : options.resolve;

  async function post(path: string, body: Uint8Array | string, contentType: string, maxBodyBytes: number, types: ReadonlySet<string>, signal: AbortSignal) {
    const boundedSignal = AbortSignal.any([signal, options.deadline?.() ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const response = await guardedRequest({
      url: endpoint + path, method: "POST", signal: boundedSignal, resolve,
      ...(typeof body === "string" ? { body } : { binaryBody: body }),
      allowPrivate: explicitlyPrivate || implicitLoopback, redirect: "error",
      requirePrivate: url.protocol === "http:" && options.key !== undefined,
      connectTimeoutMs: 5_000, idleTimeoutMs: 15_000, maxBodyBytes,
      headers: {
        "content-type": contentType,
        "content-length": String(Buffer.byteLength(body)),
        ...(options.key ? { authorization: "Bearer " + options.key } : {}),
      },
    });
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (response.status < 200 || response.status >= 300 || !types.has(mimeType) ||
        Number(response.headers.get("content-length")) > maxBodyBytes) {
      await response.body[Symbol.asyncIterator]().return?.();
      throw new VoiceProviderError("voice_provider_unavailable");
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);
    if (chunks.length === 0) throw new VoiceProviderError("voice_provider_unavailable");
    return { bytes: Buffer.concat(chunks), mimeType };
  }

  const provider: VoiceProvider = {
    verify: (signal) => provider.synthesize(
      config.language === "vi" ? "Xin chào! Đây là giọng nói của OwnBot." : "Hello! This is the OwnBot voice.",
      config.voice, signal,
    ),
    // The OpenAI-compatible speech API has no standard voice listing. Custom server voice IDs are accepted.
    listVoices: () => [],
    async transcribe(audio, signal) {
      try {
        if (audio.byteLength === 0 || audio.byteLength > VOICE_MAX_UPLOAD_BYTES) throw new Error();
        const form = new FormData();
        form.set("file", new Blob([audio], { type: "audio/wav" }), "recording.wav");
        form.set("model", config.transcriptionModel);
        if (config.language) form.set("language", config.language);
        const upload = new Request("http://localhost", { method: "POST", body: form });
        const { bytes } = await post("/audio/transcriptions", new Uint8Array(await upload.arrayBuffer()),
          upload.headers.get("content-type")!, MAX_TRANSCRIPT_BYTES, new Set(["application/json"]), signal);
        const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const text = data && typeof data === "object" && "text" in data ? data.text : undefined;
        if (typeof text !== "string" || text.length > 16_000 || text.includes("\0")) throw new Error();
        return { text: text.trim() };
      } catch {
        throw new VoiceProviderError("voice_provider_unavailable");
      }
    },
    async synthesize(text, voice, signal) {
      try {
        if (!text.trim() || text.length > VOICE_MAX_TEXT) throw new Error();
        return await post("/audio/speech", JSON.stringify({ model: config.speechModel, voice, input: text }),
          "application/json", MAX_SPEECH_BYTES, SPEECH_TYPES, signal);
      } catch {
        throw new VoiceProviderError("voice_provider_unavailable");
      }
    },
  };
  return provider;
}
