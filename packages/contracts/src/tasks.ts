import { AttachmentSchema } from "./artifacts.ts";
import { z } from "zod";

const id = z.string().uuid();
const date = z.string().datetime();
export const TASK_TITLE_LIMIT = 200;
export const TASK_TEXT_LIMIT = 20_000;
const title = z.string().trim().min(1).max(TASK_TITLE_LIMIT).refine(noNull);
const brief = z.string().trim().min(1).max(TASK_TEXT_LIMIT).refine(noNull);
const note = brief;
function noNull(value: string) { return !value.includes("\0"); }
export const TASK_STATES = ["saved", "open", "done"] as const;
export const TASK_SOURCES = ["person", "bot", "routine"] as const;
export const TASK_UPDATE_KINDS = ["note", "decision", "reopened"] as const;
/** Unresolved tasks that bots and routines made, per person. */
export const BOT_TASK_OPEN_LIMIT = 20;
export const TASK_CONTINUE_MIN_MINUTES = 15;
export const TASK_CONTINUE_MAX_MINUTES = 10_080;
export const TASK_CONTINUE_NEXT_LIMIT = 2_000;
export const TASK_CONTINUATION_LIMIT = 50;
export const TASK_NO_PROGRESS_LIMIT = 3;
export const TASK_LIST_FILE_LIMIT = 3;
export const TASK_TOOLS = ["task_create", "task_update", "task_continue"] as const;
export const TaskDisplayStatusSchema = z.enum(["saved", "resolved", "needs_input", "working", "failed", "stopped", "ready_for_review"]);
export type TaskDisplayStatus = z.infer<typeof TaskDisplayStatusSchema>;
export const TASK_REPORT_EVENT = "ownbot.task.report";
export const TASK_NOTICE_CONTEXT_BYTES = 6_144;
export const TaskReportContentSchema = z.object({
  taskId: id, runId: id, title: z.string().min(1).max(TASK_TITLE_LIMIT * 2), status: z.enum(["ready_for_review", "failed", "stopped", "needs_input"]),
  preview: z.string().min(1).max(320), afterMessageId: z.string().nullable(),
});
export const TaskReportSchema = TaskReportContentSchema.extend({ seq: z.number().int().positive(), createdAt: date });
export type TaskReport = z.infer<typeof TaskReportSchema>;
export const TaskListQuerySchema = z.object({ scope: z.enum(["active", "up_next", "resolved", "archived"]).default("active") }).strict();
export type TaskScope = z.infer<typeof TaskListQuerySchema>["scope"];

export const CreateTaskInputSchema = z.object({ botId: id, text: brief, start: z.boolean() }).strict();
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;
export const TaskCreateToolInputSchema = z.object({ botId: id.optional(), title, brief, start: z.boolean().default(true) }).strict();
export const TaskCreateToolResultSchema = z.object({ taskId: id, threadId: id }).strict();
export const TaskUpdateInputSchema = z.object({ summary: z.string().trim().min(1).max(2_000).refine(noNull).optional(), note: note.optional() })
  .strict().refine(({ summary, note }) => summary !== undefined || note !== undefined);
export const TaskContinueInputSchema = z.object({
  afterMinutes: z.number().int().min(TASK_CONTINUE_MIN_MINUTES).max(TASK_CONTINUE_MAX_MINUTES),
  next: z.string().trim().min(1).max(TASK_CONTINUE_NEXT_LIMIT).refine(noNull),
  progress: note.optional(),
}).strict();
export type TaskContinueInput = z.infer<typeof TaskContinueInputSchema>;
export const TaskActionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }).strict(),
  z.object({ action: z.literal("continue") }).strict(),
  z.object({ action: z.literal("done") }).strict(),
  z.object({ action: z.literal("retry"), runId: id.optional() }).strict(),
  z.object({ action: z.literal("stop") }).strict(),
  z.object({ action: z.literal("archive") }).strict(),
  z.object({ action: z.literal("unarchive") }).strict(),
  z.object({ action: z.literal("delete") }).strict(),
  z.object({ action: z.literal("reopen") }).strict(),
  z.object({ action: z.literal("rename"), title }).strict(),
  z.object({ action: z.literal("seen"), through: date }).strict(),
]);
export type TaskActionInput = z.infer<typeof TaskActionInputSchema>;

export const TaskSchema = z.object({
  id, botId: id, title: z.string(), brief: z.string(), state: z.enum(TASK_STATES), source: z.enum(TASK_SOURCES),
  status: TaskDisplayStatusSchema, next: z.string().max(160).regex(/^[^\r\n]*$/u).nullable(),
  continueAt: date.nullable().optional(),
  continueNote: z.string().max(TASK_CONTINUE_NEXT_LIMIT).nullable().optional(),
  threadId: id, scheduleId: id.nullable(), routineName: z.string().nullable(), suggestedByBotId: id.nullable(), summary: z.string().nullable(),
  originThreadId: id.nullable().optional(),
  activeRunId: id.nullable(), latestRunId: id.nullable(), seenAt: date.nullable(), lastActivityAt: date, createdAt: date, updatedAt: date, archivedAt: date.nullable(),
  /** Included in task lists. Total counts distinct files produced in this task, including those outside the preview. */
  fileSummary: z.object({
    files: z.array(AttachmentSchema).max(TASK_LIST_FILE_LIMIT), total: z.number().int().nonnegative(),
  }).optional(),
});
export type Task = z.infer<typeof TaskSchema>;
export const TaskUpdateSchema = z.object({ id, taskId: id, kind: z.enum(TASK_UPDATE_KINDS), text: z.string(), runId: id.nullable(), createdAt: date });
export const TaskDetailSchema = z.object({ task: TaskSchema, updates: z.array(TaskUpdateSchema), resources: z.array(AttachmentSchema) });
export type TaskDetail = z.infer<typeof TaskDetailSchema>;
export const TaskListSchema = z.object({ tasks: z.array(TaskSchema) });
