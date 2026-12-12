import { createHmac } from "node:crypto";

/** Offline provider wire format; callers supply an explicit local app or server. */
export function botHookRequest(input: { provider: "webhook" | "github"; secret: string; body: string | Uint8Array; timestamp: string; deliveryId?: string }): RequestInit {
  const bytes = typeof input.body === "string" ? Buffer.from(input.body) : Buffer.from(input.body);
  const hmac = createHmac("sha256", input.secret);
  if (input.provider === "webhook") hmac.update(input.timestamp).update(".");
  const signature = `sha256=${hmac.update(bytes).digest("hex")}`;
  return { method: "POST", body: bytes, headers: {
    "content-length": String(bytes.byteLength), "content-type": "application/json",
    ...(input.provider === "webhook" ? { "x-ownbot-timestamp": input.timestamp, "x-ownbot-signature": signature } : { "x-hub-signature-256": signature, "x-github-delivery": input.deliveryId ?? "emulated-delivery" }),
  } };
}
