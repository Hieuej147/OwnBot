import { z } from "zod";
import { ATTACHMENTS_MAX_COUNT, AttachmentsSchema } from "./artifacts.ts";
import { ChannelTaskResourcesSchema } from "./channel-resources.ts";
import { InterruptQuestionsSchema } from "./interrupts.ts";
import { ConfirmBlockSchema } from "./confirm-card.ts";
import { SkillApprovalPreviewSchema } from "./skills.ts";

/** Longest channel name, in UTF-16 code units after trimming. */
export const CHANNEL_NAME_MAX_LENGTH = 100;
/** A channel can contain this many bot members. */
export const CHANNEL_MEMBER_MAX = 10;
export const CHANNEL_FETCH_FILE_TOOL = "channel_fetch_file";
export const ChannelFetchFileInputSchema = z.object({ messageId: z.string().uuid(), artifactId: z.string().uuid() }).strict();
export const CHANNEL_HISTORY_TOOL = "channel_history";
export const CHANNEL_ASSIGN_TOOL = "channel_assign";
export const CHANNEL_RESULT_TOOL = "channel_result";
export const CHANNEL_REPLY_TOOL = "channel_reply";
export const CHANNEL_TRANSFER_TOOL = "channel_transfer";
export const CHANNEL_CANCEL_TOOL = "channel_cancel";
export const CHANNEL_REMEMBER_TOOL = "channel_remember";
export const CHANNEL_FORGET_MEMORY_TOOL = "channel_forget_memory";
export const CHANNEL_ADD_MEMBER_TOOL = "channel_add_member";
export const CHANNEL_REMOVE_MEMBER_TOOL = "channel_remove_member";
export const CHANNEL_SET_INSTRUCTIONS_TOOL = "channel_set_instructions";
export const CHANNEL_LIST_ROUTINES_TOOL = "channel_list_routines";
export const CHANNEL_CREATE_ROUTINE_TOOL = "channel_create_routine";
export const CHANNEL_UPDATE_ROUTINE_TOOL = "channel_update_routine";
export const CHANNEL_DELETE_ROUTINE_TOOL = "channel_delete_routine";

export const CHANNEL_TOOLS: readonly string[] = [
  CHANNEL_HISTORY_TOOL, CHANNEL_ASSIGN_TOOL, CHANNEL_RESULT_TOOL, CHANNEL_REPLY_TOOL,
  CHANNEL_TRANSFER_TOOL, CHANNEL_CANCEL_TOOL, CHANNEL_REMEMBER_TOOL, CHANNEL_FORGET_MEMORY_TOOL,
  CHANNEL_ADD_MEMBER_TOOL, CHANNEL_REMOVE_MEMBER_TOOL, CHANNEL_SET_INSTRUCTIONS_TOOL,
  CHANNEL_LIST_ROUTINES_TOOL, CHANNEL_CREATE_ROUTINE_TOOL, CHANNEL_UPDATE_ROUTINE_TOOL, CHANNEL_DELETE_ROUTINE_TOOL,
];

export const LIST_CHANNELS_TOOL = "list_channels";
export const SEND_TO_CHANNEL_TOOL = "send_to_channel";
export const CREATE_CHANNEL_TOOL = "create_channel";
export const UPDATE_CHANNEL_TOOL = "update_channel";
export const CHANNEL_HANDOFF_TOOLS: readonly string[] = [
  LIST_CHANNELS_TOOL, SEND_TO_CHANNEL_TOOL, CREATE_CHANNEL_TOOL, UPDATE_CHANNEL_TOOL,
];

/** Longest channel instructions (purpose and working rules), in UTF-16 code units. */
export const CHANNEL_INSTRUCTIONS_MAX_LENGTH = 4_000;
/** Longest channel message, in UTF-16 code units. */
export const CHANNEL_MESSAGE_MAX_CHARACTERS = 16_000;
export const CHANNEL_ASSIGNMENT_LIMIT = 10;
export const CHANNEL_REPLY_LIMIT = 3;
export const CHANNEL_REPLY_MAX_CHARACTERS = 1_800;
// A coordinating bot can run alongside two collaborators in the same channel.
export const CHANNEL_PARALLEL_LIMIT = 3;
export const CHANNEL_MEMORY_LIMIT = 40;
export const CHANNEL_MEMORY_MAX_CHARACTERS = 500;
export const CHANNEL_ASSIGNMENT_LIMIT_ERROR = "Work is paused because this request reached its delegation limit.";

const channelText = (max: number) => z.string().min(1).max(max).refine(
  (value) => value.trim().length > 0 && !value.includes("\0"),
  "Enter text with visible content and no NUL character.",
);

const channelPaths = z.array(z.string().min(1).max(1_024).refine((path) => !path.includes("\0"))).max(ATTACHMENTS_MAX_COUNT).optional()
    .describe("Workspace-relative files to attach to the post.");

export const ChannelAssignInputSchema = z.object({
  recipientAgentId: z.string().uuid().describe("ID of the channel member who will take this work."),
  // Leave space for the recipient tag and the heading in the stored message.
  task: channelText(12_000).describe("Describe the work and include the context needed to start it."),
  expectedResult: channelText(3_500).describe("Specify the deliverable you need back from the member."),
  sourceMessageIds: z.array(z.string().uuid()).min(1).max(20)
    .describe("List the shared messages that inform the work. Put the message to reply to first."),
  resources: ChannelTaskResourcesSchema.optional(),
  dependencies: z.array(z.string().uuid()).max(20).optional()
    .describe("IDs of tasks in this request that must settle before the assignment can start."),
  paths: channelPaths,
}).strict();

export const ChannelResultInputSchema = z.object({
  text: z.string().min(1).max(CHANNEL_MESSAGE_MAX_CHARACTERS).refine((text) => text.trim().length > 0 && !text.includes("\0")).describe("Final result to report for the current task."),
  paths: channelPaths,
}).strict();

export const ChannelReplyInputSchema = z.object({
  messageId: z.string().uuid().describe("ID of the channel message you are answering, from channel_history."),
  text: z.string().min(1).max(CHANNEL_REPLY_MAX_CHARACTERS).refine((text) => text.trim().length > 0 && !text.includes("\0")).describe("Text of your reply to the selected channel message."),
  paths: channelPaths,
}).strict();

export const ChannelCancelInputSchema = z.object({ taskId: z.string().uuid().describe("Task ID returned by channel_assign or channel_transfer.") }).strict();

const memoryText = z.string().min(1).max(CHANNEL_MEMORY_MAX_CHARACTERS).refine((text) => text.trim().length > 0 && !text.includes("\0"));
const instructionsText = z.string().max(CHANNEL_INSTRUCTIONS_MAX_LENGTH).refine((value) => !value.includes("\0"));
export const ChannelMemoryTextInputSchema = z.object({ text: memoryText.describe("The exact memory text to save or remove.") }).strict();
export const ChannelMemberInputSchema = z.object({ agentId: z.string().uuid().describe("Bot ID from list_agents.") }).strict();
export const ChannelSetInstructionsInputSchema = z.object({ instructions: instructionsText.describe("Full replacement instructions for every member. Use an empty string to clear them.") }).strict();
const toolChannelName = z.string().trim().min(1).max(CHANNEL_NAME_MAX_LENGTH).refine((value) => !value.includes("\0"));
const agentIds = z.array(z.string().uuid()).max(CHANNEL_MEMBER_MAX);
export const CreateChannelInputSchema = z.object({
  name: toolChannelName.describe("Channel name shown in the sidebar."),
  instructions: instructionsText.optional().describe("Channel purpose and standing instructions for its members."),
  isolated: z.boolean().optional().describe("Use true to keep memories made in this channel scoped to it."),
  memberAgentIds: agentIds.min(1).describe("Bot IDs from list_agents to add as members."),
  leadAgentId: z.string().uuid().optional().describe("Member that routes requests with no named recipient. Omit to create the channel without a lead."),
}).strict();
export const UpdateChannelInputSchema = z.object({
  channelId: z.string().uuid().describe("Channel ID from list_channels."),
  name: toolChannelName.optional().describe("New sidebar name for the channel."),
  instructions: instructionsText.optional().describe("Replacement instructions for all members. Use an empty string to clear them."),
  addMemberAgentIds: agentIds.optional().describe("Bot IDs from list_agents to add."),
  removeMemberAgentIds: agentIds.optional().describe("Current member IDs to remove."),
  leadAgentId: z.string().uuid().nullable().optional().describe("New lead member ID. Use null to clear the lead or omit to leave it as is."),
  archived: z.boolean().optional().describe("Use true to archive the channel or false to restore it."),
  isolated: z.boolean().optional().describe("Use true to keep new channel memories scoped to the channel."),
}).strict();

/** A group memory as the settings list it (GET /api/channels/:id/memories). createdByBotId null: the person saved it. */
export const ChannelMemorySchema = z.object({
  id: z.string().uuid(), text: z.string(), createdByBotId: z.string().uuid().nullable(), createdAt: z.string(),
}).strict();
export type ChannelMemory = z.infer<typeof ChannelMemorySchema>;
export const ChannelMemoryListSchema = z.object({ memories: z.array(ChannelMemorySchema) }).strict();
export type ChannelMemoryList = z.infer<typeof ChannelMemoryListSchema>;
export const CreateChannelMemoryBodySchema = ChannelMemoryTextInputSchema;
export type CreateChannelMemoryBody = z.infer<typeof CreateChannelMemoryBodySchema>;

export const ChannelToolHistoryInputSchema = z.object({
  beforeSequence: z.number().int().nonnegative().safe().optional().describe("Use olderBefore from the previous result to read older messages."),
  before: z.number().int().positive().safe().optional().describe("Legacy alias for beforeSequence."),
  limit: z.number().int().min(1).max(100).optional().describe("Maximum number of messages to return."),
  messageId: z.string().uuid().optional().describe("ID of a single channel message to read in parts."),
  offset: z.number().int().nonnegative().safe().optional().describe("Use nextOffset from the previous result to continue reading that message."),
}).strict();
export const ChannelIdSchema = z.string().uuid();
const channelName = toolChannelName;
const messageText = channelText(CHANNEL_MESSAGE_MAX_CHARACTERS);

export const ListChannelsInputSchema = z.object({
  archived: z.boolean().optional().describe("Set true to list archived channels instead of active channels."),
}).strict();

export const SendToChannelInputSchema = z.object({
  channelId: ChannelIdSchema.describe("ID of the destination channel from list_channels."),
  text: messageText.describe("Message to post for the channel members."),
  recipientAgentIds: agentIds.optional().describe("IDs of members to ask. Omit this field to let the channel route the message."),
  paths: channelPaths,
}).strict();

export const CreateChannelBodySchema = z.object({ name: channelName, isolated: z.boolean().optional() }).strict();
export type CreateChannelBody = z.infer<typeof CreateChannelBodySchema>;

/** The author never comes from the body: the server takes it from the authenticated actor. */
export const PostChannelNoteBodySchema = z.object({ text: messageText }).strict();
export type PostChannelNoteBody = z.infer<typeof PostChannelNoteBodySchema>;

/** Lists active channels by default. An archive query lists archived channels. */
export const ChannelListQuerySchema = z.object({
  cursor: ChannelIdSchema.optional(), limit: z.coerce.number().int().min(1).max(100).default(30),
  archived: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
}).strict();
export type ChannelListQuery = z.infer<typeof ChannelListQuerySchema>;

/** A page of history, oldest first; `before` is a sequence number from an earlier page's `olderCursor`. */
export const ChannelHistoryQuerySchema = z.object({
  before: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
export type ChannelHistoryQuery = z.infer<typeof ChannelHistoryQuerySchema>;

export const ChannelMemberSchema = z.object({ botId: z.string().uuid(), name: z.string(), addedAt: z.string() }).strict();
export type ChannelMember = z.infer<typeof ChannelMemberSchema>;

export const ChannelRecordSchema = z.object({
  id: ChannelIdSchema,
  name: z.string(),
  members: z.array(ChannelMemberSchema),
  // Matches the column default, so a record without the field reads as a shared group.
  isolated: z.boolean().default(false),
  instructions: z.string(),
  leadBotId: z.string().uuid().nullable(),
  /** Set while the channel is archived: no new messages or work, history kept. */
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();
export type ChannelRecord = z.infer<typeof ChannelRecordSchema>;

export const ChannelPageSchema = z.object({ channels: z.array(ChannelRecordSchema), nextCursor: ChannelIdSchema.nullable() }).strict();
export type ChannelPage = z.infer<typeof ChannelPageSchema>;

export const ChannelReadPositionSchema = z.object({
  seq: z.number().int().nonnegative().safe(), readSeq: z.number().int().nonnegative().safe(), unread: z.boolean(),
}).strict();
export const UnreadChannelCountSchema = z.object({ unread: z.number().int().nonnegative() }).strict();

/** Who wrote a message, as the server recorded it: a person by user id, a bot by id with its name at that time. */
/** Who wrote a channel message; the channel_messages author_kind check stores these values. */
export const CHANNEL_AUTHOR_KINDS = ["person", "bot"] as const;
export type ChannelAuthorKind = (typeof CHANNEL_AUTHOR_KINDS)[number];

export const ChannelAuthorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), userId: z.string().uuid(), name: z.string().nullable() }).strict(),
  z.object({ kind: z.literal("bot"), botId: z.string().uuid(), name: z.string() }).strict(),
]);
export type ChannelAuthor = z.infer<typeof ChannelAuthorSchema>;

/**
 * `message`: something a person or a bot said, which members read. `activity`: a row the channel
 * shows its reader (the lead's routing choice, a change), which no member's context carries.
 */
export const CHANNEL_MESSAGE_KINDS = ["message", "activity", "context_reset"] as const;
export type ChannelMessageKind = (typeof CHANNEL_MESSAGE_KINDS)[number];

/** The task a request message started, as its message shows it: one per bot it asked. */
export const ChannelMessageTaskSchema = z.object({
  id: z.string().uuid(),
  recipientBotId: z.string().uuid(),
  status: z.lazy(() => z.enum(CHANNEL_TASK_STATUSES)),
  discardReason: z.lazy(() => z.enum(CHANNEL_TASK_DISCARD_REASONS)).nullable(),
  resultMessageId: z.string().uuid().nullable(),
  executionThreadId: z.string().uuid().nullable(),
}).strict();
export type ChannelMessageTask = z.infer<typeof ChannelMessageTaskSchema>;

export const ChannelMessageSchema = z.object({
  id: z.string().uuid(),
  seq: z.number().int().positive(),
  author: ChannelAuthorSchema,
  text: z.string(),
  attachments: AttachmentsSchema.optional(),
  kind: z.enum(CHANNEL_MESSAGE_KINDS),
  /** The message this one answers or replies to, in the same channel. */
  replyToMessageId: z.string().uuid().nullable(),
  /** The tasks this message asked for (a request), in the order they were made; empty for others. */
  tasks: z.array(ChannelMessageTaskSchema),
  /** How the server decided who answers a person's message (null for other messages). */
  routing: z.lazy(() => z.enum(CHANNEL_ROUTING_STATES)).nullable(),
  createdAt: z.string(),
}).strict();
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

export const ChannelHistorySchema = z.object({
  messages: z.array(ChannelMessageSchema),
  olderCursor: z.number().int().positive().nullable(),
}).strict();
export type ChannelHistory = z.infer<typeof ChannelHistorySchema>;

/**
 * queued → admitted → the run's terminal status; discarded when the recipient left before dispatch.
 * paused: its root reached the assignment limit, and it waits for the person to continue or reassign.
 */
export const CHANNEL_TASK_STATUSES = ["queued", "admitted", "completed", "failed", "cancelled", "discarded", "paused"] as const;
export type ChannelTaskStatus = (typeof CHANNEL_TASK_STATUSES)[number];
/**
 * Why a task posts no answer. recipient_unavailable: not dispatched, the bot left or cannot work.
 * stopped: a person stopped it before it ran. channel_archived: the channel was archived before it
 * ran. result_unwritable: the run ended but the bot may no longer post. assignment_limit: a paused
 * task's root reached the assignment limit.
 */
export const CHANNEL_TASK_DISCARD_REASONS = ["recipient_unavailable", "result_unwritable", "stopped", "channel_archived", "assignment_limit"] as const;
/** The reasons a task that never ran was discarded for. */
export const CHANNEL_TASK_UNSENT_REASONS = ["recipient_unavailable", "stopped", "channel_archived"] as const satisfies readonly ChannelTaskDiscardReasonValue[];
type ChannelTaskDiscardReasonValue = (typeof CHANNEL_TASK_DISCARD_REASONS)[number];

/**
 * Records how a person's message was routed.
 * addressed: it opened with mentions, "@Name"s or @everyone. reply: it replied to a bot's message or
 * a request. follow_up: it continued open or stopped work. only_member: one bot can take work.
 * lead_pending: the lead is choosing. lead: the lead chose. note: nobody was asked (no lead, or the
 * lead chose nobody). Note-only messages from the old Note endpoint are `note` too.
 */
export const CHANNEL_ROUTING_STATES = ["addressed", "reply", "follow_up", "only_member", "lead_pending", "lead", "note"] as const;
export type ChannelRoutingState = (typeof CHANNEL_ROUTING_STATES)[number];
export type ChannelTaskDiscardReason = (typeof CHANNEL_TASK_DISCARD_REASONS)[number];
export const CHANNEL_OPERATION_ID_MAX_LENGTH = 128;
export const CHANNEL_OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
/** Most channel messages, and characters, a task's context carries before its request. */
export const CHANNEL_TASK_CONTEXT_MESSAGES = 50;
export const CHANNEL_TASK_CONTEXT_CHARACTERS = 48_000;

/**
 * A request to one bot member. The client chooses the operation id; a retry with the same id and
 * payload returns the first result. The recipient id is checked by the server like a path id.
 */
export const AssignChannelTaskBodySchema = z.object({
  recipientBotId: z.string().min(1).max(64),
  text: messageText,
  operationId: z.string().min(1).max(CHANNEL_OPERATION_ID_MAX_LENGTH).regex(CHANNEL_OPERATION_ID_PATTERN),
}).strict();
export type AssignChannelTaskBody = z.infer<typeof AssignChannelTaskBodySchema>;

/** Continue stopped work with the bot that had it (null), or Reassign it to another member. */
export const ResumeChannelTaskBodySchema = z.object({ recipientBotId: z.string().uuid().nullable() }).strict();
export type ResumeChannelTaskBody = z.infer<typeof ResumeChannelTaskBodySchema>;

/**
 * request: a message asked the bot. subtask: a member gave part of its task to another member
 * (`channel_assign`). continuation: a subtask ended, and the member that gave it continues its task.
 * reply: a member replied to another member's message (`channel_reply`), which answers it in one turn.
 */
export const CHANNEL_TASK_KINDS = ["request", "subtask", "continuation", "reply"] as const;
export type ChannelTaskKind = (typeof CHANNEL_TASK_KINDS)[number];

export const ChannelTaskSchema = z.object({
  id: z.string().uuid(),
  channelId: ChannelIdSchema,
  recipientBotId: z.string().uuid(),
  operationId: z.string(),
  status: z.enum(CHANNEL_TASK_STATUSES),
  discardReason: z.enum(CHANNEL_TASK_DISCARD_REASONS).nullable(),
  request: ChannelMessageSchema,
  resultMessageId: z.string().uuid().nullable(),
  executionThreadId: z.string().uuid().nullable(),
  runId: z.string().uuid().nullable(),
  kind: z.enum(CHANNEL_TASK_KINDS),
  /** The task this one serves: the parent of a subtask, or the task a continuation resumes. */
  parentTaskId: z.string().uuid().nullable(),
  /** The member that asked (a subtask or a bot's handoff); null: a person asked. */
  requestedByBotId: z.string().uuid().nullable(),
  /** The run waits for the person: an approval or a question in its execution thread. */
  waitingForPerson: z.boolean(),
  /** When the host created the running task's run (ISO), so a reopened group keeps the reply's count. */
  runStartedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();
export type ChannelTask = z.infer<typeof ChannelTaskSchema>;

/** Statuses a task can still leave: the client keeps following these. */
export const CHANNEL_TASK_OPEN_STATUSES = ["queued", "admitted"] as const satisfies readonly ChannelTaskStatus[];
/** Most open tasks one listing returns, oldest first. */
export const CHANNEL_OPEN_TASKS_MAX = 100;

/**
 * open: the work still in flight, so a reopened channel follows it again (results are in the
 * history). stopped: work a person stopped or that failed, which waits for Continue, Reassign or
 * Cancel (empty in an archived channel).
 */
export const ChannelTaskListQuerySchema = z.object({ state: z.enum(["open", "stopped"]) }).strict();
export type ChannelTaskListQuery = z.infer<typeof ChannelTaskListQuerySchema>;

export const ChannelTaskListSchema = z.object({
  tasks: z.array(ChannelTaskSchema),
  /** More open tasks exist than the listing returned. */
  more: z.boolean(),
}).strict();
export type ChannelTaskList = z.infer<typeof ChannelTaskListSchema>;

const operationId = z.string().min(1).max(CHANNEL_OPERATION_ID_MAX_LENGTH).regex(CHANNEL_OPERATION_ID_PATTERN);

/**
 * A person's message in the one channel composer. The server reads whom it asks from the text
 * (opening mentions, "@Name"s, @everyone) and from the message it replies to, then routes the rest
 * (follow-up, the only member, the lead). The operation id makes a retry with the same text and
 * reply return the first result; the same id with anything else is a conflict.
 */
export const SendChannelMessageBodySchema = z.object({
  text: messageText,
  operationId,
  replyToMessageId: z.string().uuid().nullable().default(null),
}).strict();
export type SendChannelMessageBody = z.input<typeof SendChannelMessageBodySchema>;

/** What one send made: its message (with the tasks it asked for so far) and every task it started. */
export const SendChannelMessageResultSchema = z.object({
  message: ChannelMessageSchema,
  tasks: z.array(ChannelTaskSchema),
}).strict();
export type SendChannelMessageResult = z.infer<typeof SendChannelMessageResultSchema>;

/** Changes a person makes to a channel. A lead must be a member that can take work; null clears it. */
export const UpdateChannelBodySchema = z.object({
  name: channelName.optional(),
  instructions: z.string().max(CHANNEL_INSTRUCTIONS_MAX_LENGTH).refine((value) => !value.includes("\0")).optional(),
  leadBotId: z.string().uuid().nullable().optional(),
  archived: z.boolean().optional(),
  isolated: z.boolean().optional(),
}).strict().refine((body) => Object.keys(body).length > 0, { message: "Nothing to change" });
export type UpdateChannelBody = z.infer<typeof UpdateChannelBodySchema>;

/** The group a channel execution thread works for (GET /api/channels/execution-threads/:threadId); null for any other id, the owner's or not. */
export const ExecutionThreadChannelSchema = z.object({ channelId: ChannelIdSchema, channelName: z.string(), botId: z.string().uuid() }).strict().nullable();
export type ExecutionThreadChannel = z.infer<typeof ExecutionThreadChannelSchema>;

/**
 * A channel task can wait for a question, approval, or hand-off. The person can answer through
 * Approvals (POST /api/approvals/inbox/:interruptId/answer). When answerTogether is set, the
 * execution chat collects all answers for the run at once.
 */
export const ChannelWaitingItemSchema = z.object({
  interruptId: z.string().uuid(),
  kind: z.enum(["approval_required", "hand_off", "question"]),
  question: InterruptQuestionsSchema.optional(),
  confirmBlock: ConfirmBlockSchema.optional(),
  skillPreview: SkillApprovalPreviewSchema.optional(),
  taskId: z.string().uuid(),
  botId: z.string().uuid(),
  threadId: z.string().uuid(),
  toolName: z.string(),
  /** The call's stored arguments as JSON text, or null when unavailable. */
  arguments: z.string().nullable(),
  message: z.string(),
  answerTogether: z.boolean(),
  live: z.literal(true).optional(),
  createdAt: z.string(),
}).strict();
export type ChannelWaitingItem = z.infer<typeof ChannelWaitingItemSchema>;
export const ChannelWaitingSchema = z.object({ items: z.array(ChannelWaitingItemSchema) }).strict();
export type ChannelWaiting = z.infer<typeof ChannelWaitingSchema>;
