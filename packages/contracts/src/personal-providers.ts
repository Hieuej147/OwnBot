import { z } from "zod";
import { ProviderLoginSchema } from "./provider-settings.ts";

export const PERSONAL_PROVIDER_LOGIN_TTL_MS = 10 * 60_000;

export const PersonalProviderNonceSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const PersonalProviderFlowIdSchema = z.string().uuid();
export const PersonalProviderFlowSchema = z.object({
  id: PersonalProviderFlowIdSchema,
  expiresAt: z.number().int().positive(),
  state: z.enum(["connecting", "ready", "failed"]),
  challenge: ProviderLoginSchema.optional(),
  nonce: PersonalProviderNonceSchema.optional(),
}).strict();
export type PersonalProviderFlow = z.infer<typeof PersonalProviderFlowSchema>;
export const PersonalProviderAnswerSchema = z.object({
  nonce: PersonalProviderNonceSchema,
  code: z.string().trim().min(1).max(2048).regex(/^[!-~]+$/),
}).strict();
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
  execution.extend({ action: z.literal("answer"), code: PersonalProviderAnswerSchema.shape.code }).strict(),
  z.object({ action: z.literal("remove"), home: PersonalProviderHomeSchema, flowId: PersonalProviderFlowIdSchema.optional() }).strict(),
]);
export type PersonalProviderExecutorCommand = z.infer<typeof PersonalProviderExecutorCommandSchema>;
export const PersonalProviderExecutorResultSchema = z.object({
  state: PersonalProviderFlowSchema.shape.state,
  challenge: ProviderLoginSchema.optional(),
}).strict();
export type PersonalProviderExecutorResult = z.infer<typeof PersonalProviderExecutorResultSchema>;
