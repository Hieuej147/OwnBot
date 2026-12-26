import { z } from "zod";
import { ProviderApiKeySchema, ProviderLoginSchema } from "./provider-settings.ts";

export const PERSONAL_PROVIDER_LOGIN_TTL_MS = 10 * 60_000;
// A 4096-character key may double in size when JSON escapes it.
export const PERSONAL_PROVIDER_ANSWER_BODY_MAX_BYTES = 10 * 1024;

export const PersonalProviderNonceSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const PersonalProviderFlowIdSchema = z.string().uuid();
export const PersonalProviderChallengeSchema = z.union([
  ProviderLoginSchema,
  z.object({ kind: z.literal("key"), named: z.boolean() }).strict(),
]);
export const PersonalProviderFlowSchema = z.object({
  id: PersonalProviderFlowIdSchema,
  expiresAt: z.number().int().positive(),
  state: z.enum(["connecting", "ready", "failed"]),
  challenge: PersonalProviderChallengeSchema.optional(),
  nonce: PersonalProviderNonceSchema.optional(),
}).strict();
export type PersonalProviderFlow = z.infer<typeof PersonalProviderFlowSchema>;
const codeAnswer = z.object({
  nonce: PersonalProviderNonceSchema,
  code: z.string().trim().min(1).max(2048).regex(/^[!-~]+$/),
}).strict();
const keyAnswer = z.object({
  nonce: PersonalProviderNonceSchema,
  key: ProviderApiKeySchema,
}).strict();
export const PersonalProviderAnswerSchema = z.union([codeAnswer, keyAnswer]);
export type PersonalProviderAnswer = z.infer<typeof PersonalProviderAnswerSchema>;
export const PersonalProviderHomeSchema = z.object({
  userId: z.string().uuid(),
  homeRef: z.string().uuid(),
  generation: z.number().int().positive().max(2_147_483_647),
}).strict();
export type PersonalProviderHome = z.infer<typeof PersonalProviderHomeSchema>;

const execution = z.object({
  home: PersonalProviderHomeSchema,
  flowId: PersonalProviderFlowIdSchema,
  expiresAt: z.number().int().positive(),
});
export const PersonalProviderExecutorCommandSchema = z.discriminatedUnion("action", [
  execution.extend({ action: z.literal("start") }).strict(),
  execution.extend({ action: z.literal("poll") }).strict(),
  execution.extend({ action: z.literal("confirm") }).strict(),
  execution.extend({ action: z.literal("answer"), code: codeAnswer.shape.code }).strict(),
  execution.extend({ action: z.literal("save_key"), key: keyAnswer.shape.key }).strict(),
  z.object({ action: z.literal("remove"), home: PersonalProviderHomeSchema, flowId: PersonalProviderFlowIdSchema.optional() }).strict(),
]);
export type PersonalProviderExecutorCommand = z.infer<typeof PersonalProviderExecutorCommandSchema>;
export const PersonalProviderExecutorResultSchema = z.object({
  state: PersonalProviderFlowSchema.shape.state,
  challenge: PersonalProviderChallengeSchema.optional(),
}).strict();
export type PersonalProviderExecutorResult = z.infer<typeof PersonalProviderExecutorResultSchema>;
