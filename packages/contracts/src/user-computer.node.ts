import { createHmac, timingSafeEqual } from "node:crypto";

export const USER_COMPUTER_SIGNATURE_HEADER = "x-ownbot-computer-signature";
const WINDOW_MS = 30_000;

function sign(key: string, path: string, body: string, issuedAt: number) {
  const derived = createHmac("sha256", key).update("ownbot.user-computer.internal.key.v1").digest();
  const mac = createHmac("sha256", derived).update(`POST\n${path}\n${issuedAt}\n${body}`).digest("hex");
  return `${issuedAt}.${mac}`;
}

export function signUserComputerRequest(key: string, path: string, body: string, issuedAt = Date.now()) {
  return sign(key, path, body, issuedAt);
}

export function createUserComputerVerifier(key: string, now = Date.now) {
  const seen = new Map<string, number>();
  return (path: string, body: string, signature: string | undefined) => {
    if (!signature || !/^\d{13}\.[a-f0-9]{64}$/.test(signature)) return false;
    const issuedAt = Number(signature.slice(0, 13));
    const time = now();
    if (time - issuedAt > WINDOW_MS || issuedAt - time > 5_000) return false;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(key, path, body, issuedAt)))) return false;
    for (const [previous, expires] of seen) {
      if (time > expires) seen.delete(previous);
    }
    if (seen.has(signature) || seen.size >= 10_000) return false;
    seen.set(signature, issuedAt + WINDOW_MS);
    return true;
  };
}

/** Read bounded NDJSON lines independent of the HTTP chunk boundaries. */
export async function* userComputerLines(
  body: ReadableStream<Uint8Array>, maxLineBytes: number, signal: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        if (bytes !== 0) throw new Error("Incomplete computer stream");
        return;
      }
      let start = 0;
      while (start < value.length) {
        const newline = value.indexOf(10, start);
        const end = newline < 0 ? value.length : newline;
        const part = value.subarray(start, end);
        bytes += part.length;
        if (bytes > maxLineBytes) throw new Error("Computer frame exceeds the message limit");
        if (part.length) parts.push(part);
        if (newline < 0) break;
        const line = decoder.decode(Buffer.concat(parts, bytes));
        bytes = 0;
        parts.length = 0;
        yield line;
        start = end + 1;
      }
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
