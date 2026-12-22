import { z } from "zod";
import { holdsCredential } from "./credential-text.ts";

export const USER_COMPUTER_CHUNK_BYTES = 256 * 1024;
const encodedChunkLength = 4 * Math.ceil(USER_COMPUTER_CHUNK_BYTES / 3);
export const USER_COMPUTER_MAX_MESSAGE_BYTES = encodedChunkLength + 4096;
export const USER_COMPUTER_CONNECT_PATH = "/api/me/computers/connect";
export const USER_COMPUTER_INTERNAL_PATH = "/internal/computers/request";

export const UserComputerIdSchema = z.string().uuid().transform((id) => id.toLowerCase());
const name = z.string().trim().min(1).max(80);
const platform = z.string().min(1).max(32);
const appVersion = z.string().min(1).max(32);
const timestamp = z.string().datetime();
const id = UserComputerIdSchema;

export const USER_COMPUTER_COMMAND_TOOL = "my_computer_run_command";
export const USER_COMPUTER_COMMAND_OUTPUT_BYTES = 1024 * 1024;
export const USER_COMPUTER_COMMAND_TIMEOUT_SECONDS = 300;
export const USER_COMPUTER_FILE_TOOLS: readonly string[] = [
  "my_computer_list_files", "my_computer_read_file", "my_computer_write_file",
  "my_computer_send_file", "my_computer_receive_file",
];

export const USER_COMPUTER_TOOLS = [...USER_COMPUTER_FILE_TOOLS, USER_COMPUTER_COMMAND_TOOL];

const count = z.number().int().nonnegative().safe();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const seq = count;
const path = z.string().min(1).max(4096).refine((value) => !value.includes("\0"));
const encoding = z.enum(["text", "base64"]);
const destination = {
  path, mode: z.enum(["create", "overwrite", "append"]), createParents: z.boolean().optional(),
};
const base64 = z.string().max(encodedChunkLength).refine((value) => {
  const digits = value.replace(/={1,2}$/, "");
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*$/.test(digits) &&
    Math.floor(digits.length * 3 / 4) <= USER_COMPUTER_CHUNK_BYTES &&
    (digits.length % 4 === 0 && digits.length === value.length ||
      digits.length % 4 === 2 && value.length - digits.length === 2 ||
      digits.length % 4 === 3 && value.length - digits.length === 1);
});
const chunk = base64.refine((value) => value.length !== 0);
const fileInfo = {
  name: z.string(), kind: z.enum(["file", "directory", "other"]), size: count, modifiedAt: count.nullable(),
};

export const UserComputerListFilesSchema = z.object({
  path, depth: z.number().int().min(1).max(3).optional(), includeHidden: z.boolean().optional(),
}).strict();
export const UserComputerReadFileSchema = z.object({
  path, offset: count.optional(), length: count.max(USER_COMPUTER_CHUNK_BYTES).optional(), encoding,
}).strict();
export const UserComputerWriteFileSchema = z.object({
  ...destination, encoding, data: z.string().max(encodedChunkLength),
}).strict();
export const UserComputerDestinationSchema = z.object(destination).strict();
export const UserComputerPathSchema = z.object({ path }).strict();

const commandText = (value: string) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
const env = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).refine(
    (key) => !/(token|secret|password|api_?key|credential|authorization)/i.test(key) &&
      !Object.hasOwn(Object.prototype, key),
    "Use public environment variables only",
  ),
  z.string().max(1024).refine(commandText).refine((value) => !holdsCredential(value), "Use public environment values only"),
).refine((value) => Object.keys(value).length <= 8);

export const UserComputerCommandArgsSchema = z.object({
  command: path.refine((value) => commandText(value) && value.trim().length > 0),
  cwd: path.refine(commandText).optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
  env: env.optional(),
}).strict();

const commandRun = UserComputerCommandArgsSchema.extend({ type: z.literal("command.run") });
const commonRequests = [
  z.object({ type: z.literal("ping") }).strict(),
  UserComputerListFilesSchema.extend({ type: z.literal("files.list") }),
  UserComputerPathSchema.extend({ type: z.literal("files.stat") }),
  UserComputerReadFileSchema.extend({ type: z.literal("files.read") }),
  UserComputerWriteFileSchema.extend({ type: z.literal("files.write") }),
  UserComputerPathSchema.extend({ type: z.literal("files.upload") }),
  UserComputerDestinationSchema.extend({ type: z.literal("files.download"), bytes: count, sha256 }),
] as const;
export const UserComputerWorkerRequestSchema = z.discriminatedUnion("type", [...commonRequests, commandRun]);
export const UserComputerRequestSchema = z.discriminatedUnion("type", [
  ...commonRequests, commandRun.extend({ confirm: z.boolean(), botName: name }),
]);

export const UserComputerErrorCodeSchema = z.enum([
  "offline", "sharing_off", "update_desktop", "timeout", "denied", "not_found", "permission_denied", "is_directory",
  "not_a_file", "exists", "disk_full", "io_error", "binary_file", "invalid_data", "checksum_mismatch",
]);

export const UserComputerDataSchema = z.object({ type: z.literal("data"), seq, chunk }).strict();
export const UserComputerEndSchema = z.object({ type: z.literal("end") }).strict();
export const UserComputerDownloadFrameSchema = z.discriminatedUnion("type", [UserComputerDataSchema, UserComputerEndSchema]);
export const UserComputerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ok: z.literal(true), at: count }).strict(),
  z.object({ type: z.literal("error"), code: UserComputerErrorCodeSchema }).strict(),
  z.object({ type: z.literal("files.list"), entries: z.array(z.object(fileInfo).strict()).max(512), truncated: z.boolean(), count }).strict(),
  z.object({ type: z.literal("files.stat"), ...fileInfo }).strict(),
  z.object({ type: z.literal("files.read"), data: z.string().max(encodedChunkLength), bytes: count.max(USER_COMPUTER_CHUNK_BYTES), eof: z.boolean() }).strict(),
  z.object({ type: z.literal("files.write"), bytes: count }).strict(),
  UserComputerDataSchema,
  z.object({ type: z.literal("ack"), seq }).strict(),
  z.object({ type: z.literal("ready") }).strict(),
  z.object({ type: z.literal("command.waiting"), seq }).strict(),
  z.object({ type: z.literal("command.started"), seq, confirmed: z.boolean() }).strict(),
  z.object({ type: z.literal("stdout"), seq, chunk: z.string().min(1).max(16 * 1024) }).strict(),
  z.object({ type: z.literal("stderr"), seq, chunk: z.string().min(1).max(16 * 1024) }).strict(),
  z.object({
    type: z.literal("exit"), code: z.number().int().min(0).max(255).nullable(),
    signal: z.number().int().min(1).max(64).optional(), durationMs: count, truncated: z.boolean(),
    timedOut: z.literal(true).optional(),
  }).strict(),
  z.object({ type: z.literal("denied") }).strict(),
  z.object({ type: z.literal("cancelled") }).strict(),
  z.object({ type: z.literal("working") }).strict(),
  z.object({ type: z.literal("done"), bytes: count, sha256 }).strict(),
]);

export const UserComputerHelloSchema = z.object({
  type: z.literal("hello"), computerId: id.optional(), name, platform, appVersion, enabled: z.boolean(), files: z.literal(true).optional(),
  commands: z.literal(true).optional(),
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
  UserComputerDataSchema.extend({ id }),
  UserComputerEndSchema.extend({ id }),
  z.object({ type: z.literal("ack"), id, seq }).strict(),
  z.object({ type: z.literal("revoked"), reason: z.enum(["removed", "device_revoked"]) }).strict(),
]);

export const UserComputerListSchema = z.object({
  computers: z.array(z.object({
    id, name, platform, appVersion, connected: z.boolean(), lastConnectedAt: timestamp.nullable(),
  }).strict()),
}).strict();
export const UserComputerGrantSchema = z.object({
  enabled: z.boolean(),
  runWithoutAsking: z.boolean().optional(),
}).strict();
export const UserComputerCommandPreferenceSchema = z.object({ runWithoutAsking: z.boolean() }).strict();

export const UserComputerRunSchema = z.object({ userId: id, botId: id, threadId: id, runId: id }).strict();
export const UserComputerInternalRequestSchema = z.object({
  nonce: id,
  scope: UserComputerRunSchema,
  computerId: id,
  request: UserComputerWorkerRequestSchema.optional(),
}).strict();

export type UserComputerHello = z.infer<typeof UserComputerHelloSchema>;
export type UserComputerFrame = z.infer<typeof UserComputerFrameSchema>;
export type UserComputerWorkerRequest = z.infer<typeof UserComputerWorkerRequestSchema>;
export type UserComputerRequest = z.infer<typeof UserComputerRequestSchema>;
export type UserComputerFromServer = z.infer<typeof UserComputerFromServerSchema>;
export type UserComputerList = z.infer<typeof UserComputerListSchema>;
export type UserComputerRun = z.infer<typeof UserComputerRunSchema>;

export type UserComputerDownloadFrame = z.infer<typeof UserComputerDownloadFrameSchema>;
export type UserComputerErrorCode = z.infer<typeof UserComputerErrorCodeSchema>;
