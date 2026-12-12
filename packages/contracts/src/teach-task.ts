import { z } from "zod";
import type { ProviderId } from "./providers.ts";
import { DraftSkillSchema, SkillProcedureSchema, type SkillProcedure } from "./skill-learning.ts";
import { WebsiteLoginValueSchema } from "./sandbox-desktop.ts";

export const TEACH_DURATION_MS = 5 * 60_000;
export const TEACH_DRAFT_TTL_MS = 30 * 60_000;
export const TEACH_MAX_STEPS = 60;
export const TEACH_MAX_RECORDING_BYTES = 8 * 1024;
export const TEACH_MAX_REQUEST_BYTES = 24 * 1024;
export const TEACH_PROTECTED_INPUT_TOOL = "teach_protected_input";
export const TEACH_PROTECTED_INPUT_BYTES = 12 * 1024;
/** CLI providers whose short drafting call disables local session persistence. */
export const TEACH_DRAFT_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>(["claude", "codex", "pi", "inception", "deepseek", "openrouter"]);

/** Whether a bot's runtime can draft a taught task; the server still checks the actor's provider access. */
export function canTeachRuntime(runtime: { kind: string; provider?: ProviderId | null }): boolean {
  return runtime.kind === "cli" && !!runtime.provider && TEACH_DRAFT_PROVIDERS.has(runtime.provider);
}

export const TeachIdSchema = z.string().uuid();
export const StartTeachingSchema = z.object({
  goal: z.string().trim().min(1).max(500).refine((value) => !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value)),
  capability: z.string().min(1).max(1068),
}).strict();
export const TEACH_NAVIGATION_KEYS = ["Tab", "Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Backspace", "Delete"] as const;
const coordinate = z.number().int().min(0).max(8192);
const pointerAction = z.enum(["down", "move", "up"]);
const desktopPointer = { kind: z.literal("desktop_pointer"), action: z.enum(["down", "up"]) };
export const TeachStepSchema = z.union([
  z.object({ kind: z.literal("desktop_focus"), app: z.enum(["browser", "desktop"]) }).strict(),
  z.object({ ...desktopPointer, button: z.enum(["left", "middle", "right"]),
    x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799) }).strict(),
  z.object({ ...desktopPointer, masked: z.literal(true) }).strict(),
  z.object({ kind: z.literal("page"), host: z.string().regex(/^[a-z0-9.-]{1,253}$/i) }).strict(),
  z.object({ kind: z.literal("page"), masked: z.literal(true) }).strict(),
  z.object({ kind: z.literal("click"), role: z.enum(["link", "button", "menuitem", "tab", "checkbox", "radio", "select", "field"]), label: z.string().max(120) }).strict(),
  z.object({ kind: z.literal("key"), key: z.enum(TEACH_NAVIGATION_KEYS) }).strict(),
  z.object({ kind: z.literal("key"), masked: z.literal(true), sensitive: z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal("pointer"), action: pointerAction, button: z.enum(["left", "middle", "right"]),
    x: coordinate, y: coordinate }).strict(),
  z.object({ kind: z.literal("pointer"), action: pointerAction, masked: z.literal(true) }).strict(),
  z.object({ kind: z.literal("scroll"), direction: z.enum(["up", "down", "left", "right"]) }).strict(),
  z.object({ kind: z.literal("clipboard"), action: z.enum(["copy", "cut", "paste"]), masked: z.literal(true) }).strict(),
  z.object({ kind: z.literal("protected_input"), masked: z.literal(true) }).strict(),
]);
export type TeachStep = z.infer<typeof TeachStepSchema>;

/** Page text may echo private input, even on a later page or in another tab. */
export function createTeachStepFilter(redact: (text: string) => string) {
  let privateInput = false;
  let protectedInput = false;
  return (step: TeachStep): TeachStep => {
    if (step.kind === "protected_input") protectedInput = true;
    if ((step.kind === "key" && "masked" in step) || step.kind === "clipboard" || step.kind === "protected_input") privateInput = true;
    if (protectedInput && step.kind === "pointer") return { kind: "pointer", action: step.action, masked: true };
    if (protectedInput && step.kind === "desktop_pointer") return { kind: "desktop_pointer", action: step.action, masked: true };
    if (step.kind === "page" && "host" in step && (privateInput || redact(step.host) !== step.host)) {
      return { kind: "page", masked: true };
    }
    if (step.kind === "click") {
      const label = privateInput ? "" : redact(step.label).slice(0, 120).replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, " ");
      return { ...step, label };
    }
    return step;
  };
}
export const TeachRecordingSchema = z.object({ steps: z.array(TeachStepSchema).max(TEACH_MAX_STEPS), truncated: z.boolean() }).strict();
export type TeachRecording = z.infer<typeof TeachRecordingSchema>;
export const CaptureCommandSchema = z.object({
  id: TeachIdSchema,
  action: z.enum(["start", "stop", "discard"]),
}).strict();
export type CaptureCommand = z.infer<typeof CaptureCommandSchema>;
export const CaptureReplySchema = z.union([
  z.object({ status: z.enum(["ok", "busy", "not_found", "unavailable"]) }).strict(),
  z.object({ status: z.literal("recorded"), recording: TeachRecordingSchema }).strict(),
]);
export type CaptureReply = z.infer<typeof CaptureReplySchema>;

export const TeachProtectedInputSchema = z.object({ value: WebsiteLoginValueSchema }).strict();
export const SealedTeachInputSchema = z.object({ sealed: z.string().regex(/^[A-Za-z0-9_-]+$/).max(TEACH_PROTECTED_INPUT_BYTES - 100) }).strict();
export const DesktopTeachInputSchema = SealedTeachInputSchema.extend({ id: TeachIdSchema }).strict();
export const TeachProtectedInputResultSchema = z.object({ status: z.enum(["ok", "busy", "not_found", "refused", "unavailable"]) }).strict();
export type DesktopTeachInput = z.infer<typeof DesktopTeachInputSchema>;
export type TeachProtectedInputResult = z.infer<typeof TeachProtectedInputResultSchema>;

export const TeachDraftCardSchema = z.object({
  botId: z.string().uuid(),
  sessionId: TeachIdSchema,
  draft: DraftSkillSchema.extend({ source: z.literal("teach_task") }),
  truncated: z.boolean(),
}).strict();
export type TeachDraftCard = z.infer<typeof TeachDraftCardSchema>;

export const TeachingSessionSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recording"), id: TeachIdSchema, goal: z.string(), expiresAt: z.number() }).strict(),
  z.object({ status: z.literal("drafting"), id: TeachIdSchema }).strict(),
  z.object({ status: z.literal("draft"), id: TeachIdSchema, draft: DraftSkillSchema, truncated: z.boolean(), threadId: z.string().uuid().optional() }).strict(),
  z.object({ status: z.literal("saved"), id: TeachIdSchema, skillId: z.string().uuid(), name: z.string() }).strict(),
]);
export const TeachingStatusSchema = TeachingSessionSchema.nullable();
export const TeachingCapabilitiesSchema = z.object({ enabled: z.boolean() }).strict();
export type TeachingSession = z.infer<typeof TeachingSessionSchema>;
export const TeachingTestBodySchema = z.object({ draft: SkillProcedureSchema.optional() }).strict();
export const TeachingTestSchema = z.object({ threadId: z.string().uuid(), runId: z.string().uuid() }).strict();

export function draftSkillBody(draft: SkillProcedure): string {
  const bullets = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");
  return [
    `## When to use\n\n${draft.whenToUse}`,
    `## Steps\n\n${draft.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
    ...(draft.inputs?.length ? [`## Inputs\n\n${bullets(draft.inputs)}`] : []),
    `## Checks\n\n${bullets(draft.checks)}`,
    `## When to ask first\n\n${bullets(draft.askFirst)}`,
  ].join("\n\n");
}

export function taughtTaskPrompt(draft: SkillProcedure): string {
  return `Perform the reviewed task ${JSON.stringify(draft.name)} once. Follow the normal tool policy and approvals. Ask before taking any step that needs confirmation, and report the result of the checks.\n\n${draft.description}\n\n${draftSkillBody(draft)}`;
}
