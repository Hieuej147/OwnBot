import { z } from "zod";

export const ScreenActionSchema = z.enum(["view", "control", "release", "done", "skip"]);
export type ScreenAction = z.infer<typeof ScreenActionSchema>;
export const ComputerLifecycleActionSchema = z.enum(["start", "wake", "stop", "heartbeat"]);
export type ComputerLifecycleAction = z.infer<typeof ComputerLifecycleActionSchema>;
export const ScreenModeSchema = z.enum(["view", "control"]);
export type ScreenMode = z.infer<typeof ScreenModeSchema>;
export const ScreenTakeoverAnswerSchema = z.object({ takeoverId: z.string().uuid() }).strict();
export const ScreenRenewBodySchema = z.object({ capability: z.string().max(1068) }).strict();
export const ComputerPanelStatusSchema = z.object({
  state: z.enum(["off", "starting", "running", "suspending", "suspended", "error", "firewall_required", "unavailable"]),
  generation: z.number().int().positive().safe().optional(),
}).strict();
export type ComputerPanelStatus = z.infer<typeof ComputerPanelStatusSchema>;
export const ComputerScreenStatusSchema = ComputerPanelStatusSchema.extend({ desktopAttached: z.boolean() });
export const PendingTakeoverSchema = z.object({
  botId: z.string().uuid(), takeoverId: z.string().uuid(),
}).strict();
export const PendingTakeoversSchema = z.object({ items: z.array(PendingTakeoverSchema) }).strict();
export type PendingTakeovers = z.infer<typeof PendingTakeoversSchema>;
export const SupervisorTakeoversSchema = z.object({
  items: z.array(PendingTakeoverSchema.extend({ generation: z.number().int().positive().safe() })),
}).strict();
export type ScreenSession = z.infer<typeof ScreenSessionSchema>;

export const ScreenSessionSchema = z.object({
  mode: ScreenModeSchema,
  expiresAt: z.string().datetime(),
  url: z.string().url(),
  takeoverId: ScreenTakeoverAnswerSchema.shape.takeoverId.optional(),
}).strict();
export const ConditionalScreenSessionSchema = ScreenSessionSchema.nullable();

export const ScreenInstanceSchema = z.object({ instance: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const ScreenModeResultSchema = ScreenInstanceSchema.extend({ takeoverId: ScreenTakeoverAnswerSchema.shape.takeoverId.optional() });
export const SCREEN_TTL_MS = 120_000;

/** A single stock noVNC entry point and its modules. Never forward arbitrary player paths. */
export function isScreenAsset(asset: string): boolean {
  return /^(?:embed\.html|clipboard-bridge\.js|mobile-keyboard\.js|(?:core|vendor)\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.js)$/i.test(asset);
}
