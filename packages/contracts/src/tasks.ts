import { AttachmentSchema } from "./artifacts.ts";
import { z } from "zod";

const id = z.string().uuid();
const date = z.string().datetime();
const title = z.string().trim().min(1).max(200).refine(noNull);
const brief = z.string().trim().min(1).max(20_000).refine(noNull);
const note = brief;
function noNull(value: string) { return !value.includes("\0"); }
export const TASK_STATES = ["open", "review", "done", "cancelled"] as const;
export const TASK_SOURCES = ["person", "bot", "routine"] as const;
export const TASK_UPDATE_KINDS = ["note", "decision", "proposed_done", "reopened"] as const;
/** Open or in-review tasks that bots and routines made, per person. A bot cannot flood the list. */
export const BOT_TASK_OPEN_LIMIT = 20;
export const TASK_TOOLS = ["task_create", "task_update", "task_propose_done"] as const;
export const TaskDisplayStatusSchema = z.enum(["needs_input", "working", "idle", "review", "done", "cancelled"]);
export type TaskDisplayStatus = z.infer<typeof TaskDisplayStatusSchema>;
export const TaskListQuerySchema = z.object({ scope: z.enum(["active", "scheduled", "done", "archived"]).default("active") }).strict();
export type TaskScope = z.infer<typeof TaskListQuerySchema>["scope"];

export const CreateTaskInputSchema = z.object({ botId: id, title, brief }).strict();
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;
export const TaskUpdateInputSchema = z.object({ summary: z.string().trim().min(1).max(2_000).refine(noNull).optional(), note: note.optional() })
  .strict().refine(({ summary, note }) => summary !== undefined || note !== undefined);
export const TaskProposeDoneInputSchema = z.object({ result: note }).strict();
export const TaskActionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("done") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("archive") }).strict(),
  z.object({ action: z.literal("reopen") }).strict(),
  z.object({ action: z.literal("rename"), title }).strict(),
  z.object({ action: z.literal("request_changes"), text: note }).strict(),
  z.object({ action: z.literal("seen"), through: date }).strict(),
]);
export type TaskActionInput = z.infer<typeof TaskActionInputSchema>;

export const TaskSchema = z.object({
  id, botId: id, title: z.string(), brief: z.string(), state: z.enum(TASK_STATES), source: z.enum(TASK_SOURCES),
  status: TaskDisplayStatusSchema, threadId: id, scheduleId: id.nullable(), summary: z.string().nullable(),
  activeRunId: id.nullable(), seenAt: date.nullable(), lastActivityAt: date, createdAt: date, updatedAt: date, archivedAt: date.nullable(),
});
export type Task = z.infer<typeof TaskSchema>;
export const TaskUpdateSchema = z.object({ id, taskId: id, kind: z.enum(TASK_UPDATE_KINDS), text: z.string(), runId: id.nullable(), createdAt: date });
export const TaskDetailSchema = z.object({ task: TaskSchema, updates: z.array(TaskUpdateSchema), resources: z.array(AttachmentSchema) });
export const TaskListSchema = z.object({
  tasks: z.array(TaskSchema),
  schedules: z.array(z.object({ id, name: z.string(), enabled: z.boolean(), nextRunAt: date.nullable() })),
});
