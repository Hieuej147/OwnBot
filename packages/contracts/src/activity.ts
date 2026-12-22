import { z } from "zod";
import { SANDBOX_COMMAND_MAX_BYTES } from "./sandbox.ts";

/**
 * Activity of a running tool call (AG-UI ACTIVITY_SNAPSHOT / ACTIVITY_DELTA, @ag-ui/core 0.0.59).
 * Only the executor makes these, for a local governed tool that reports progress; a remote agent's
 * ACTIVITY_* frames are dropped at ingress. The model never reads an activity: it gets exactly one
 * TOOL_CALL_RESULT, as for any tool. Clients show it inside the call's card.
 *
 * "sandbox.command": the output of one sandbox command as it runs. The snapshot opens it
 * `{toolCallId, status: "running", chunks: []}`; each delta appends chunks
 * (`{op: "add", path: "/chunks/-", value: {stream, text}}`); the last delta sets status, exitCode
 * and truncated. Bounds: a chunk holds at most ACTIVITY_CHUNK_MAX_BYTES, all chunks at most
 * ACTIVITY_OUTPUT_MAX_BYTES, a call at most ACTIVITY_MAX_DELTAS deltas (the last one included).
 */
export const SANDBOX_COMMAND_ACTIVITY = "sandbox.command";

/** Largest text of one chunk, in UTF-8 bytes. */
export const ACTIVITY_CHUNK_MAX_BYTES = 8 * 1024;
/** Largest text of all the chunks of one activity, in UTF-8 bytes; the rest is dropped (truncated). */
export const ACTIVITY_OUTPUT_MAX_BYTES = 64 * 1024;
/** Most ACTIVITY_DELTA frames one call sends, the final one included. */
export const ACTIVITY_MAX_DELTAS = 32;
/** Most chunks one activity holds (each delta adds a few). */
export const ACTIVITY_MAX_CHUNKS = 256;

const utf8 = new TextEncoder();
export const utf8Bytes = (text: string): number => utf8.encode(text).length;

export const SANDBOX_COMMAND_STATUSES = ["waiting", "running", "completed", "failed", "cancelled"] as const;
export type SandboxCommandStatus = (typeof SANDBOX_COMMAND_STATUSES)[number];

export const COMPUTER_ACTIVITY_LIMIT = 30;
export const COMPUTER_ACTIVITY_TAIL_LENGTH = 4_000;
export const ComputerActivitySchema = z.object({
  items: z.array(z.object({
    id: z.string().uuid(),
    createdAt: z.string().datetime(),
    status: z.enum(SANDBOX_COMMAND_STATUSES),
    command: z.string().max(SANDBOX_COMMAND_MAX_BYTES).optional(),
    output: z.string().max(COMPUTER_ACTIVITY_TAIL_LENGTH),
    exitCode: z.number().int().nullable().optional(),
    truncated: z.boolean().optional(),
  }).strict()).max(COMPUTER_ACTIVITY_LIMIT),
}).strict();

export const ActivityChunkSchema = z
  .object({
    stream: z.enum(["stdout", "stderr"]),
    text: z.string().refine((text) => utf8Bytes(text) <= ACTIVITY_CHUNK_MAX_BYTES, "chunk too large"),
  })
  .strict();

export const SandboxCommandActivitySchema = z
  .object({
    toolCallId: z.string().min(1).max(256),
    status: z.enum(SANDBOX_COMMAND_STATUSES),
    chunks: z.array(ActivityChunkSchema).max(ACTIVITY_MAX_CHUNKS),
    exitCode: z.number().int().nullable().optional(),
    truncated: z.boolean().optional(),
  })
  .strict()
  .refine(
    (content) => content.chunks.reduce((sum, chunk) => sum + utf8Bytes(chunk.text), 0) <= ACTIVITY_OUTPUT_MAX_BYTES,
    "output too large",
  );

export type ActivityChunk = z.infer<typeof ActivityChunkSchema>;
export type SandboxCommandActivity = z.infer<typeof SandboxCommandActivitySchema>;

/** An activity as a tool message stores it and the history contract serves it. */
export const StoredActivitySchema = z
  .object({
    messageId: z.string().min(1).max(256),
    activityType: z.literal(SANDBOX_COMMAND_ACTIVITY),
    content: SandboxCommandActivitySchema,
  })
  .strict();

export type StoredActivity = z.infer<typeof StoredActivitySchema>;

/** The only JSON Patch operations a sandbox.command delta holds. */
export const SandboxCommandPatchOpSchema = z.discriminatedUnion("path", [
  z.object({ op: z.literal("add"), path: z.literal("/chunks/-"), value: ActivityChunkSchema }).strict(),
  z.object({ op: z.literal("replace"), path: z.literal("/status"), value: z.enum(SANDBOX_COMMAND_STATUSES) }).strict(),
  z.object({ op: z.literal("add"), path: z.literal("/exitCode"), value: z.number().int().nullable() }).strict(),
  z.object({ op: z.literal("add"), path: z.literal("/truncated"), value: z.boolean() }).strict(),
]);

export type SandboxCommandPatchOp = z.infer<typeof SandboxCommandPatchOpSchema>;

/**
 * Applies a sandbox.command delta's patch, all or nothing, as a client applies JSON Patch: the new
 * content, or null when the patch holds an operation OwnBot never sends or the result breaks a bound
 * (the delta is then skipped, as @ag-ui/client and react-ag-ui skip a patch that fails).
 */
export function applySandboxCommandPatch(content: SandboxCommandActivity, patch: unknown): SandboxCommandActivity | null {
  const ops = z.array(SandboxCommandPatchOpSchema).safeParse(patch);
  if (!ops.success) return null;
  const next: SandboxCommandActivity = { ...content, chunks: [...content.chunks] };
  for (const op of ops.data) {
    if (op.path === "/chunks/-") next.chunks.push(op.value);
    else if (op.path === "/status") next.status = op.value;
    else if (op.path === "/exitCode") next.exitCode = op.value;
    else next.truncated = op.value;
  }
  const checked = SandboxCommandActivitySchema.safeParse(next);
  return checked.success ? checked.data : null;
}
