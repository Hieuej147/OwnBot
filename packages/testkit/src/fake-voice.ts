import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { VOICE_SAMPLE_RATE } from "@ownbot/contracts";

export function fakeVoiceWav(durationMs: number): Buffer<ArrayBuffer> {
  const count = Math.floor(durationMs * VOICE_SAMPLE_RATE / 1000);
  const bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  bytes.writeUInt32LE(VOICE_SAMPLE_RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 200 * i / VOICE_SAMPLE_RATE) * 1000), 44 + i * 2);
  return bytes;
}

export async function startFakeVoiceServer(options: {
  transcripts: readonly string[];
  speechMs?: number;
  refuseSpeech?: boolean;
}) {
  const transcripts = [...options.transcripts];
  const spoken: { input: string; voice: string; model: string }[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.method === "POST" && request.url === "/v1/audio/transcriptions") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ text: transcripts.shift() ?? "" }));
      } else if (request.method === "POST" && request.url === "/v1/audio/speech") {
        spoken.push(JSON.parse(Buffer.concat(chunks).toString()));
        if (options.refuseSpeech) {
          response.writeHead(502, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "fake-private-upstream-details" }));
        } else {
          response.writeHead(200, { "content-type": "audio/wav" });
          response.end(fakeVoiceWav(options.speechMs ?? 150));
        }
      } else {
        response.writeHead(404).end();
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  return {
    endpoint: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
    spoken,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
