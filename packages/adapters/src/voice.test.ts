import { afterEach, expect, test, vi } from "vitest";
import * as transport from "./guarded-http.ts";
import { checkVoiceEndpoint, createOpenAiVoiceProvider } from "./voice.ts";

afterEach(() => vi.restoreAllMocks());

const config = (endpoint: string) => ({ endpoint, transcriptionModel: "whisper", speechModel: "speech", voice: "default", language: "vi" });
const options = { privateOrigins: new Set<string>() };
const signal = () => new AbortController().signal;
const address = "http://127.0.0.1:8000/v1";

function response(type: string, text: string, status = 200, length?: number): transport.GuardedResponse {
  const headers = new Headers({ "content-type": type, ...(length === undefined ? {} : { "content-length": String(length) }) });
  async function* body() { yield new TextEncoder().encode(text); }
  return { status, headers, body: body(), address: "127.0.0.1" };
}

test("sends compatible multipart and JSON requests with Unicode and an optional language and key", async () => {
  const request = vi.spyOn(transport, "guardedRequest").mockImplementation(async ({ url }) => url.endsWith("/transcriptions")
    ? response("application/json; charset=utf-8", JSON.stringify({ text: " Xin chào! " })) : response("audio/wav", "clip"));
  const provider = createOpenAiVoiceProvider(config(address), { ...options, key: "sample-test-key" });
  expect(await provider.transcribe(Uint8Array.of(0, 1, 2), signal())).toEqual({ text: "Xin chào!" });
  expect(await provider.synthesize("Xin chào, bạn khỏe không?", "custom", signal())).toMatchObject({ mimeType: "audio/wav" });
  await createOpenAiVoiceProvider({ ...config(address), language: null }, options).transcribe(Uint8Array.of(0), signal());
  const [transcribe, speak, keyless] = request.mock.calls.map(([input]) => input);
  expect(transcribe).toMatchObject({ url: address + "/audio/transcriptions", method: "POST", requirePrivate: true,
    headers: { authorization: "Bearer sample-test-key" } });
  expect(Buffer.from(transcribe!.binaryBody!).toString()).toContain('name="language"\r\n\r\nvi');
  expect(Buffer.from(transcribe!.binaryBody!).toString()).toContain('filename="recording.wav"');
  expect(JSON.parse(speak!.body!)).toEqual({ model: "speech", voice: "custom", input: "Xin chào, bạn khỏe không?" });
  expect(keyless!.headers.authorization).toBeUndefined();
  expect(Buffer.from(keyless!.binaryBody!).toString()).not.toContain('name="language"');
});

test("rejects redirects, oversized bodies and provider errors with a fixed code", async () => {
  const request = vi.spyOn(transport, "guardedRequest")
    .mockRejectedValueOnce(new transport.GuardedHttpError("redirect", 307))
    .mockRejectedValueOnce(new transport.GuardedHttpError("too_large"))
    .mockResolvedValueOnce(response("application/json", "", 200, 70_000))
    .mockResolvedValueOnce(response("application/json", "sensitive upstream error", 401));
  const provider = createOpenAiVoiceProvider(config(address), { ...options, key: "test-key" });
  for (let attempt = 0; attempt < 4; attempt++) {
    await expect(provider.transcribe(Uint8Array.of(1), signal())).rejects.toMatchObject({ message: "voice_provider_unavailable" });
  }
  expect(request).toHaveBeenCalledTimes(4);
  expect(request.mock.calls.every(([input]) => input.redirect === "error" && input.maxBodyBytes === 65_536)).toBe(true);
  await expect(provider.transcribe(new Uint8Array(8 * 1024 * 1024 + 1), signal())).rejects.toThrow("voice_provider_unavailable");
  await expect(provider.synthesize("a".repeat(2001), "default", signal())).rejects.toThrow("voice_provider_unavailable");
  expect(request).toHaveBeenCalledTimes(4);
});

test("aborts a hung upstream on either caller cancellation or the injected deadline", async () => {
  for (const fromCaller of [false, true]) {
    const caller = new AbortController();
    const deadline = new AbortController();
    const request = vi.spyOn(transport, "guardedRequest").mockImplementation((input) => new Promise((_, reject) => {
      input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
    }));
    const provider = createOpenAiVoiceProvider(config(address), { ...options, deadline: () => deadline.signal });
    const pending = provider.verify(caller.signal);
    (fromCaller ? caller : deadline).abort(new Error("private cause"));
    await expect(pending).rejects.toThrow("voice_provider_unavailable");
    expect(request.mock.calls[0]?.[0].signal.aborted).toBe(true);
    request.mockRestore();
  }
});

test("requires configured private origins and blocks metadata and keyed public HTTP after DNS", async () => {
  const privateUrl = "http://10.0.0.2:8080/v1";
  expect(() => checkVoiceEndpoint(privateUrl, options.privateOrigins)).toThrow("voice_endpoint_not_allowed");
  expect(checkVoiceEndpoint(privateUrl, new Set(["http://10.0.0.2:8080"]))).toBe(privateUrl);
  for (const host of ["169.254.169.254", "100.100.100.200", "[fd00:ec2::254]"]) {
    const url = "http://" + host;
    expect(() => checkVoiceEndpoint(url, new Set([url]))).toThrow("voice_endpoint_not_allowed");
  }
  for (const address of ["93.184.216.34", "169.254.169.254"]) {
    const origin = "http://speech.example.test";
    const resolve = vi.fn(async () => [{ address, family: 4 }]);
    const provider = createOpenAiVoiceProvider(config(origin), { privateOrigins: new Set([origin]), resolve, key: "test-key" });
    await expect(provider.verify(signal())).rejects.toThrow("voice_provider_unavailable");
    expect(resolve).toHaveBeenCalledWith("speech.example.test");
  }
});
