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
