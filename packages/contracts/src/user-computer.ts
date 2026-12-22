import { z } from "zod";

export const USER_COMPUTER_MAX_MESSAGE_BYTES = 1024 * 1024;
export const USER_COMPUTER_CONNECT_PATH = "/api/me/computers/connect";
export const USER_COMPUTER_INTERNAL_PATH = "/internal/computers/request";

export const UserComputerIdSchema = z.string().uuid().transform((id) => id.toLowerCase());
const name = z.string().trim().min(1).max(80);
const platform = z.string().min(1).max(32);
const appVersion = z.string().min(1).max(32);
const timestamp = z.string().datetime();
const id = UserComputerIdSchema;

export const UserComputerRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }).strict(),
]);
export const UserComputerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ok: z.literal(true), at: z.number().int().nonnegative().safe() }).strict(),
  z.object({ type: z.literal("error"), code: z.enum(["offline", "timeout", "denied"]) }).strict(),
]);

export const UserComputerHelloSchema = z.object({
  type: z.literal("hello"), computerId: id.optional(), name, platform, appVersion, enabled: z.boolean(),
}).strict();
export const UserComputerToServerSchema = z.discriminatedUnion("type", [
  UserComputerHelloSchema,
  z.object({ type: z.literal("state"), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal("frame"), id, frame: UserComputerFrameSchema }).strict(),
]);
export const UserComputerFromServerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello-ack"), computerId: id }).strict(),
  z.object({ type: z.literal("request"), id, request: UserComputerRequestSchema }).strict(),
  z.object({ type: z.literal("cancel"), id }).strict(),
  z.object({ type: z.literal("revoked"), reason: z.enum(["removed", "device_revoked"]) }).strict(),
]);

export const UserComputerListSchema = z.object({
  computers: z.array(z.object({
    id, name, platform, appVersion, connected: z.boolean(), lastConnectedAt: timestamp.nullable(),
  }).strict()),
}).strict();
export const UserComputerGrantSchema = z.object({ enabled: z.boolean() }).strict();

export const UserComputerRunSchema = z.object({ userId: id, botId: id, threadId: id, runId: id }).strict();
export const UserComputerInternalRequestSchema = z.object({
  nonce: id,
  scope: UserComputerRunSchema,
  computerId: id,
  request: UserComputerRequestSchema.optional(),
}).strict();

export type UserComputerHello = z.infer<typeof UserComputerHelloSchema>;
export type UserComputerFrame = z.infer<typeof UserComputerFrameSchema>;
export type UserComputerRequest = z.infer<typeof UserComputerRequestSchema>;
export type UserComputerFromServer = z.infer<typeof UserComputerFromServerSchema>;
export type UserComputerList = z.infer<typeof UserComputerListSchema>;
export type UserComputerRun = z.infer<typeof UserComputerRunSchema>;
