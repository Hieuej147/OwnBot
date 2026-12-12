import { z } from "zod";

export const VOICE_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const VOICE_MAX_RECORDING_MS = 30_000;
export const VOICE_MAX_TEXT = 2_000;
export const VOICE_SAMPLE_RATE = 16_000;
export const VoiceTurnSchema = z.literal(true).optional();

const hasNoNullCharacter = (value: string) => !value.includes("\0");
export const VoiceNameSchema = z.string().trim().min(1).max(100).refine(hasNoNullCharacter);
const VoiceConfigSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  transcriptionModel: VoiceNameSchema,
  speechModel: VoiceNameSchema,
  voice: VoiceNameSchema,
  language: z.string().regex(/^[a-z]{2,3}$/).nullable(),
});

export const VoiceSettingsBodySchema = VoiceConfigSchema.extend({
  language: VoiceConfigSchema.shape.language.optional(),
  key: z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/).nullable().optional(),
}).strict();
export const VoiceSettingsResponseSchema = z.object({
  config: VoiceConfigSchema.extend({ hasKey: z.boolean() }).nullable(),
});
export const VoiceStatusSchema = z.object({ enabled: z.boolean(), workerReady: z.boolean().optional() });
export const VoiceTranscriptSchema = z.object({ text: z.string().max(16_000).refine(hasNoNullCharacter) });
export const VoiceSpeakBodySchema = z.object({
  text: z.string().trim().min(1).max(VOICE_MAX_TEXT).refine(hasNoNullCharacter),
}).strict();

export type VoiceSettingsBody = z.infer<typeof VoiceSettingsBodySchema>;
export type VoiceSettingsResponse = z.infer<typeof VoiceSettingsResponseSchema>;
