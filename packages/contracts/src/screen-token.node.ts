import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { SCREEN_TTL_MS, ScreenActionSchema, ScreenInstanceSchema, ScreenModeSchema, ScreenTakeoverAnswerSchema } from "./sandbox-screen.ts";
import { CaptureCommandSchema, TeachIdSchema } from "./teach-task.ts";
import { OWNER_FILE_MAX_BYTES } from "./sandbox-owner.ts";

const scope = z.object({
  userId: z.string().uuid(),
  botId: z.string().uuid(),
  ownerKey: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.number().int().positive().safe(),
  sessionId: z.string().uuid(),
  expiresAt: z.number().int().positive().safe(),
});
const claims = z.discriminatedUnion("purpose", [
  scope.extend({ purpose: z.literal("instance") }).strict(),
  scope.extend({ purpose: z.literal("view-if-attached") }).strict(),
  scope.merge(ScreenInstanceSchema.partial()).extend({ purpose: z.literal("session"), action: ScreenActionSchema, takeoverId: ScreenTakeoverAnswerSchema.shape.takeoverId.optional() }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("relay"), mode: ScreenModeSchema }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("renew") }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("teach"), capture: CaptureCommandSchema }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("teach-input"), id: TeachIdSchema, requestId: TeachIdSchema }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("terminal") }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("terminal-relay") }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("owner-file"), operation: z.enum(["list", "download"]), pathHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("screenshot") }).strict(),
  scope.merge(ScreenInstanceSchema).extend({ purpose: z.literal("owner-upload"), pathHash: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().min(0).max(OWNER_FILE_MAX_BYTES) }).strict(),
  scope.pick({ userId: true, expiresAt: true }).extend({ purpose: z.literal("takeover-list") }).strict(),
]);
export type ScreenClaims = z.infer<typeof claims>;
export type ScreenTargetClaims = Exclude<ScreenClaims, { purpose: "takeover-list" }>;

export function ownerFilePathHash(path: string): string {
  return createHash("sha256").update(path).digest("hex");
}

function signature(payload: string, key: string): Buffer {
  return createHmac("sha256", key).update(`ownbot.screen.v1.${payload}`).digest();
}

export function signScreenToken(key: string, claim: ScreenClaims): string {
  const payload = Buffer.from(JSON.stringify(claims.parse(claim))).toString("base64url");
  return `${payload}.${signature(payload, key).toString("base64url")}`;
}

export function verifyScreenToken(key: string, token: string, now = Date.now()): ScreenClaims | null {
  if (!/^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [payload, mac] = token.split(".") as [string, string];
  const expected = signature(payload, key);
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected.toString("base64url")))) return null;
  try {
    const claim = claims.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    return claim.expiresAt > now && claim.expiresAt <= now + SCREEN_TTL_MS ? claim : null;
  } catch {
    return null;
  }
}
