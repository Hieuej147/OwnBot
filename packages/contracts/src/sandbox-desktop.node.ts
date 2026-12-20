import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { authorityPayload, SANDBOX_AUTHORITY_MAX_TTL_MS, type SandboxAuthority } from "./sandbox.ts";
import { WebsiteLoginFillSchema, type DesktopEnvelope, type DesktopOperation, type WebsiteLoginFill } from "./sandbox-desktop.ts";
import { TeachProtectedInputSchema } from "./teach-task.ts";

export const DESKTOP_SOCKET = "/opt/ownbot/desktop-run/broker.sock";

export function desktopKey(computerToken: string): string {
  return createHmac("sha256", computerToken).update("ownbot.desktop.v1").digest("hex");
}

export function signDesktopOperation(key: string, authority: SandboxAuthority, operation: DesktopOperation, fileMaxBytes?: number): string {
  const ordered = JSON.stringify(["ownbot.desktop.operation.v1", authorityPayload(authority), operation, ...(fileMaxBytes === undefined ? [] : [fileMaxBytes])], (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHmac("sha256", key).update(ordered).digest("hex");
}

export function verifyDesktopOperation(key: string, envelope: DesktopEnvelope, now = Date.now()): boolean {
  const { authority, operation, signature, fileMaxBytes } = envelope;
  return authority.issuedAt <= now + 5_000 && authority.expiresAt > now &&
    authority.expiresAt - authority.issuedAt <= SANDBOX_AUTHORITY_MAX_TTL_MS &&
    timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(signDesktopOperation(key, authority, operation, fileMaxBytes), "hex"));
}

const fillKey = (key: string) => createHmac("sha256", key).update("ownbot.desktop.fill.v1").digest();

export function sealDesktopFill(key: string, fill: WebsiteLoginFill): string {
  return seal(fillKey(key), fill);
}

export function openDesktopFill(key: string, sealed: string): WebsiteLoginFill {
  return WebsiteLoginFillSchema.parse(open(fillKey(key), sealed));
}

const teachInputKey = (key: string, id: string, requestId: string | null) =>
  createHmac("sha256", key).update(JSON.stringify(["ownbot.teach.input.v1", id, requestId])).digest();

export function sealTeachInput(key: string, id: string, requestId: string | null, value: string): string {
  return seal(teachInputKey(key, id, requestId), { value });
}

export function openTeachInput(key: string, id: string, requestId: string | null, sealed: string): string {
  return TeachProtectedInputSchema.parse(open(teachInputKey(key, id, requestId), sealed)).value;
}

function seal(key: Buffer, payload: object): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function open(key: Buffer, sealed: string): unknown {
  const bytes = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const json = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  return JSON.parse(json);
}
