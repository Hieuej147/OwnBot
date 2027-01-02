import { z } from "zod";
import { CliSignInUnavailableReasonSchema, GatewaySignInAvailabilitySchema, ProviderIdSchema, ProviderNativeToolModeSchema } from "./providers.ts";
import { ThinkingLevelSchema } from "./schedules.ts";

const loginUrl = z.string().max(2048).refine((value) => {
  const parsed = URL.parse(value);
  return parsed?.protocol === "https:" && !parsed.username && !parsed.password && !parsed.hash;
});
export const ProviderLoginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), url: loginUrl, acceptsCode: z.boolean() }).strict(),
  z.object({ kind: z.literal("device"), url: loginUrl, code: z.string().max(32) }).strict(),
]);

export const ProviderUsageWindowSchema = z.object({
  kind: z.enum(["primary", "secondary"]),
  usedPercent: z.number().finite().nonnegative(),
  durationMinutes: z.number().int().positive().max(525_600).optional(),
  resetsAt: z.number().int().positive().max(253_402_300_799).optional(),
  observedAt: z.number().int().positive(),
}).strict();
export type ProviderUsageWindow = z.infer<typeof ProviderUsageWindowSchema>;
const ProviderUsageWindowsSchema = z.array(ProviderUsageWindowSchema).min(1).max(2);
export const ProviderUsageReportSchema = z.object({
  sessionStartedAt: z.number().int().positive(),
  windows: ProviderUsageWindowsSchema,
}).strict();
export type ProviderUsageReport = z.infer<typeof ProviderUsageReportSchema>;

export const ProviderSettingSchema = z.object({
  id: ProviderIdSchema,
  status: z.enum(["unavailable", "not_installed", "signed_out", "connecting", "ready", "rate_limited"]),
  versions: z.array(z.string().max(80)),
  version: z.string().max(80).nullable(),
  updateVersion: z.string().max(80).optional(),
  update: z.object({
    reason: z.string().optional(),
    checking: z.boolean(),
    checkedAt: z.number().optional(),
    failed: z.literal(true).optional(),
    unverified: z.literal(true).optional(),
    publishedAt: z.string().optional(),
    notesUrl: loginUrl.optional(),
  }).strict().optional(),
  previousVersion: z.string().max(80).optional(),
  installTask: z.object({
    stage: z.enum(["download", "verify", "install", "version", "isolation", "initialize", "session", "activate", "interrupted"]),
    failed: z.boolean(),
  }).strict().optional(),
  usage: ProviderUsageWindowsSchema.optional(),
  login: ProviderLoginSchema.optional(),
  gatewaySignIn: GatewaySignInAvailabilitySchema.optional(),
  signInUnavailableReason: CliSignInUnavailableReasonSchema.optional(),
  acceptsKey: z.boolean(),
  /** Usable without signing in (OpenCode's free models); a key is then optional. */
  signInOptional: z.literal(true).optional(),
  /** Present for providers that work without an account: true when an account is signed in or a key is saved. */
  signedIn: z.boolean().optional(),
}).strict();
export const ProviderUpdatePreferenceSchema = z.object({ checkForCliUpdates: z.boolean() }).strict();
export const ProviderNativeToolPreferenceSchema = z.object({ nativeTools: ProviderNativeToolModeSchema }).strict();
export const ProviderSettingsSchema = ProviderUpdatePreferenceSchema.partial().extend({
  providers: z.array(ProviderSettingSchema),
  nativeTools: z.record(ProviderIdSchema, ProviderNativeToolModeSchema).optional(),
}).strict();
export const ProviderModelsSchema = z.object({
  models: z.array(z.object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    efforts: z.array(ThinkingLevelSchema).max(ThinkingLevelSchema.options.length),
    defaultEffort: ThinkingLevelSchema.optional(),
    isDefault: z.boolean().optional(),
  }).strict()).max(1000),
}).strict();
export const ProviderApiKeySchema = z.string().trim().min(1).max(4096).regex(/^[!-~]+$/);
export const ProviderCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("install"), version: z.string().max(80) }).strict(),
  z.object({ action: z.literal("update"), version: z.string().max(80) }).strict(),
  z.object({ action: z.literal("rollback"), version: z.string().max(80) }).strict(),
  z.object({ action: z.literal("skip"), version: z.string().max(80) }).strict(),
  z.object({ action: z.literal("check") }).strict(),
  z.object({ action: z.literal("refresh_models") }).strict(),
  z.object({ action: z.literal("connect") }).strict(),
  z.object({ action: z.literal("answer"), code: z.string().trim().min(1).max(2048).regex(/^[!-~]+$/) }).strict(),
  z.object({ action: z.literal("key"), key: ProviderApiKeySchema }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
]);
export type ProviderSetting = z.infer<typeof ProviderSettingSchema>;
export type ProviderModels = z.infer<typeof ProviderModelsSchema>;
export type ProviderCommand = z.infer<typeof ProviderCommandSchema>;
