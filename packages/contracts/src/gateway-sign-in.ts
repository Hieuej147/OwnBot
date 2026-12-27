import { z } from "zod";
import { PersonalProviderFlowIdSchema, PersonalProviderNonceSchema } from "./personal-providers.ts";
import { GatewaySignInAvailabilitySchema, GatewaySignInStatusSchema, PersonalGatewayProviderSchema } from "./providers.ts";

export const GATEWAY_SIGN_IN_BODY_MAX_BYTES = 8 * 1024;
export const CLAUDE_SETUP_TOKEN_MAX_LENGTH = 4096;
export const MISTRAL_API_KEY_MAX_LENGTH = 4096;
export const CODEX_DEVICE_VERIFICATION_URL = "https://auth.openai.com/codex/device";
const base64 = (max: number) => z.string().min(4).max(max).regex(/^(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}==|[a-z0-9+/]{3}=)?$/i);

export const GatewaySignInAnswerSchema = z.object({
  nonce: PersonalProviderNonceSchema,
  wrappedKey: base64(512),
  iv: base64(16),
  ciphertext: base64(5500),
}).strict();
export type GatewaySignInAnswer = z.infer<typeof GatewaySignInAnswerSchema>;

const kimiVerificationOrigins = new Set([
  "https://auth.kimi.com", "https://www.kimi.com", "https://kimi.com", "https://www.kimi.ai", "https://kimi.ai",
]);
export const KimiDeviceVerificationUrlSchema = z.string().max(2048).refine((value) => {
  if (!value.startsWith("https://") || /[\s\\]/.test(value)) return false;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return !!url && kimiVerificationOrigins.has(url.origin) && !url.username && !url.password;
});

const challenge = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("device"), url: z.union([z.literal(CODEX_DEVICE_VERIFICATION_URL), KimiDeviceVerificationUrlSchema]),
    code: z.string().regex(/^[a-z0-9-]{1,64}$/i),
  }).strict(),
  z.object({ kind: z.literal("claude_setup_token"), publicKey: base64(512) }).strict(),
  z.object({ kind: z.literal("mistral_api_key"), publicKey: base64(512) }).strict(),
]);
export const GatewaySignInFlowSchema = z.object({
  id: PersonalProviderFlowIdSchema,
  expiresAt: z.number().int().positive(),
  state: GatewaySignInStatusSchema,
  challenge: challenge.optional(),
  nonce: PersonalProviderNonceSchema.optional(),
  pollAfterMs: z.number().int().min(250).max(900_000).optional(),
}).strict();
export type GatewaySignInFlow = z.infer<typeof GatewaySignInFlowSchema>;
export const GatewaySignInResultSchema = GatewaySignInFlowSchema.omit({ nonce: true });
export type GatewaySignInResult = z.infer<typeof GatewaySignInResultSchema>;
export const GatewaySignInStatusResultSchema = z.object({
  codex: GatewaySignInAvailabilitySchema.optional(),
  claude: GatewaySignInAvailabilitySchema.optional(),
  kimi: GatewaySignInAvailabilitySchema.optional(),
  mistral: GatewaySignInAvailabilitySchema.optional(),
}).strict();
export type GatewaySignInStatusResult = z.infer<typeof GatewaySignInStatusResultSchema>;

const actor = z.object({ userId: z.string().uuid(), session: PersonalProviderNonceSchema });
const account = actor.extend({ provider: PersonalGatewayProviderSchema });
const flow = account.extend({ flowId: PersonalProviderFlowIdSchema });
export const GatewaySignInCommandSchema = z.discriminatedUnion("action", [
  actor.extend({ action: z.literal("status") }).strict(),
  account.extend({ action: z.literal("start") }).strict(),
  account.extend({ action: z.literal("disconnect") }).strict(),
  flow.extend({ action: z.literal("poll") }).strict(),
  flow.extend({ action: z.literal("cancel") }).strict(),
  flow.extend({ action: z.literal("answer"), answer: GatewaySignInAnswerSchema }).strict(),
]);
export type GatewaySignInCommand = z.infer<typeof GatewaySignInCommandSchema>;

export function gatewaySignInAnswerContext(flowId: string, nonce: string) {
  return new TextEncoder().encode(JSON.stringify(["ownbot.gateway-sign-in.answer.v1", flowId, nonce]));
}
