import { PendingChatQueueItemSchema } from "./chat-queue.ts";
import { VoiceTurnSchema } from "./voice.ts";
import { z } from "zod";
import { CHANNEL_ASSIGN_TOOL, CHANNEL_REPLY_TOOL, CHANNEL_TRANSFER_TOOL, SEND_TO_CHANNEL_TOOL } from "./channels.ts";
import { RichUiSurfaceHeaderSchema } from "./a2ui.ts";
import { AttachmentsSchema } from "./artifacts.ts";
import { StoredActivitySchema } from "./activity.ts";
import { PlanActivitySchema } from "./plan.ts";
import { TaskReportSchema } from "./tasks.ts";
import { BotMemoryChangeSchema } from "./bot-memories.ts";
import { BotMailboxEntrySchema, BotMessageViewSchema } from "./bot-messaging.ts";
import { INTERRUPT_KINDS } from "./interrupts.ts";
import { SUBAGENT_STATUSES } from "./message-content.ts";
import { StoredReasoningSchema } from "./reasoning.ts";
import { ContextCompactionMarkerSchema, ContextUsageSchema } from "./context-compaction.ts";
import { ClearThreadContextResponseSchema, MessageIdSchema, ThreadReadPositionSchema } from "./threads.ts";
import { ThreadSkillLearningSchema } from "./skill-learning.ts";
import { TeachDraftCardSchema } from "./teach-task.ts";

export const ThreadHistoryQuerySchema = z.object({
  scope: z.enum(["current", "earlier"]).default("current"),
  messageId: MessageIdSchema.optional(),
});
export type ThreadHistoryQuery = z.infer<typeof ThreadHistoryQuerySchema>;

const taskReportCursor = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ThreadTaskReportQuerySchema = ThreadHistoryQuerySchema.pick({ scope: true }).extend({
  cursor: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(taskReportCursor),
});
export const ThreadTaskReportPageSchema = z.object({
  taskReports: z.array(TaskReportSchema),
  nextCursor: taskReportCursor.nullable(),
});
export type ThreadTaskReportPage = z.infer<typeof ThreadTaskReportPageSchema>;

const StoredToolCallSchema = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
});

const StoredSubagentSchema = z.object({
  subagentRunId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  result: z.string().optional(),
  parentToolCallId: z.string(),
  parentSubagentRunId: z.string().optional(),
  status: z.enum(SUBAGENT_STATUSES),
});

const InterruptOriginWireSchema = z.object({
  kind: z.enum(INTERRUPT_KINDS),
  botId: z.string().optional(),
  threadId: z.string().optional(),
  runId: z.string().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  subagentRunId: z.string().optional(),
  parentSubagentRunId: z.string().optional(),
  parentToolCallId: z.string().optional(),
});

const WireInterruptSchema = z.object({
  id: z.string(),
  reason: z.string(),
  message: z.string().optional(),
  toolCallId: z.string().optional(),
  responseSchema: z.record(z.unknown()).optional(),
  expiresAt: z.string().optional(),
  metadata: z.object({ ownbot: InterruptOriginWireSchema }),
});

/** A running server-side run that the existing events endpoint can replay from its first frame. */
export const RunActivitySourceSchema = z.enum(["routine", "handoff"]);
export type RunActivitySource = z.infer<typeof RunActivitySourceSchema>;

/** Tools that pass work to another bot, a task, or a group: while one runs, the bot hands off. */
export const RUN_HANDOFF_TOOLS: readonly string[] = [
  "send_message", "task_create", "task_continue", CHANNEL_ASSIGN_TOOL, CHANNEL_REPLY_TOOL,
  CHANNEL_TRANSFER_TOOL, SEND_TO_CHANNEL_TOOL, "agent", "task", "spawn_agent", "subagent", "run_subagent",
];

export const ThreadHistoryActiveRunSchema = z.object({
  runId: z.string(),
  startSeq: z.number(),
  source: RunActivitySourceSchema.optional(),
  /** When the host created the run, so a status timer keeps its count when the chat is shown again. */
  startedAt: z.string().datetime().optional(),
});

/** One persisted message row returned by GET /api/threads/:id/messages. */
export const ThreadHistoryMessageSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  runId: z.string().nullable().optional(),
  role: z.enum(["user", "assistant", "system", "tool", "reasoning"]),
  reasoning: StoredReasoningSchema.optional(),
  content: z.string(),
  botMessage: BotMessageViewSchema.optional(),
  voice: VoiceTurnSchema,
  attachments: AttachmentsSchema.optional(),
  toolCalls: z.array(StoredToolCallSchema).optional(),
  surfaces: z.array(RichUiSurfaceHeaderSchema).optional(),
  /** Assistant, the first of its run: the latest plan the run showed (AG-UI PLAN activity). */
  plan: PlanActivitySchema.optional(),
  teachDraft: TeachDraftCardSchema.optional(),
  toolCallId: z.string().optional(),
  error: z.string().optional(),
  /** Tool: the output its call showed while it ran (ACTIVITY_*), as the live card showed it. */
  activity: StoredActivitySchema.optional(),
  interrupts: z.array(WireInterruptSchema).optional(),
  expiredInterrupts: z.array(z.object({ id: z.string(), toolCallId: z.string() })).optional(),
  subagentRunId: z.string().optional(),
  subagents: z.array(StoredSubagentSchema).optional(),
  createdAt: z.string(),
  reactions: z.array(z.object({ emoji: z.string(), count: z.number(), reacted: z.boolean() })),
});

/**
 * The current thread-history wire contract. Zod object schemas accept and strip unknown fields so
 * additive server fields remain forward-compatible while missing or invalid known fields fail.
 */
export const RoutineThreadEventSchema = z.object({
  seq: z.number().int(), createdAt: z.string().datetime(), type: z.enum(["routine.created", "routine.updated", "routine.fired"]),
  routineId: z.string().uuid(), name: z.string().optional(), enabled: z.boolean().optional(), runId: z.string().uuid().optional(),
});
/** What a completed turn changed in the bot's memory (the "Memory changed" line under its answer). */
export const MemoryChangeThreadEventSchema = z.object({
  seq: z.number().int(), createdAt: z.string().datetime(), runId: z.string().uuid(), changes: z.array(BotMemoryChangeSchema),
  origin: z.literal("review").optional(),
});
export type MemoryChangeThreadEvent = z.infer<typeof MemoryChangeThreadEventSchema>;
export const ThreadHistoryResponseSchema = z.object({
  messages: z.array(ThreadHistoryMessageSchema),
  headId: z.string().nullable(),
  readPosition: ThreadReadPositionSchema.optional(),
  readTarget: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("interrupt"), id: z.string().uuid() }),
    z.object({ kind: z.literal("delivery"), id: z.string().uuid() }),
    z.object({ kind: z.literal("message"), id: MessageIdSchema }),
  ]).optional(),
  reset: ClearThreadContextResponseSchema.optional(),
  activeRun: ThreadHistoryActiveRunSchema.nullable().optional(),
  routineThread: z.literal(true).optional(),
  lastRunError: z.object({ runId: z.string(), message: z.string() }).optional(),
  queue: z.array(PendingChatQueueItemSchema).optional(),
  routineEvents: z.array(RoutineThreadEventSchema).optional(),
  memoryChanges: z.array(MemoryChangeThreadEventSchema).optional(),
  skillLearning: ThreadSkillLearningSchema.optional(),
  contextCompaction: z.object({
    supported: z.boolean(), awaitingApproval: z.boolean(),
    usage: ContextUsageSchema.nullable(),
    warning: z.enum(["ineffective", "failed"]).nullable(),
    markers: z.array(ContextCompactionMarkerSchema),
  }).optional(),
  mailbox: z.array(BotMailboxEntrySchema).optional(),
  taskReports: z.array(TaskReportSchema).optional(),
  taskReportsNextCursor: taskReportCursor.optional(),
});

export type ThreadHistoryActiveRun = z.infer<typeof ThreadHistoryActiveRunSchema>;
export type ThreadHistoryMessage = z.infer<typeof ThreadHistoryMessageSchema>;
export type ThreadHistoryResponse = z.infer<typeof ThreadHistoryResponseSchema>;
