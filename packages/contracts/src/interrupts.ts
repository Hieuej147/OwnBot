import { z } from "zod";
import { SkillApprovalPreviewSchema } from "./skills.ts";
import { AnswerConfirmBodySchema, type ConfirmAnswer, type ConfirmBlock } from "./confirm-card.ts";
import type { ProtectedSecretPrompt } from "./api-keys.ts";

/**
 * run_interrupts.kind: what OwnBot waits for. "approval_required" = the policy said ask about a
 * tool OwnBot runs (sent with the AG-UI reason "tool_call"); "question" = input requested by
 * a bot during its turn. "remote_approval" = a bot's external agent
 * asks to approve one of its own tool calls; OwnBot forwards the answer and runs nothing.
 * "hand_off" (Approvals) = the person does the action themselves. "I did it myself" records
 * done_by_person on live CLI interrupts and approved on resume-based interrupts.
 */
export const INTERRUPT_KINDS = ["approval_required", "question", "remote_approval", "hand_off"] as const;
export type InterruptKind = (typeof INTERRUPT_KINDS)[number];

/** Who raised the interrupt. Legacy rows with a null origin came from OwnBot. */
export const INTERRUPT_ORIGINS = ["ownbot", "remote"] as const;
export type InterruptOriginKind = (typeof INTERRUPT_ORIGINS)[number];

/** pending until answered (resolved), dropped (cancelled) or past expires_at (expired); then final. */
export const INTERRUPT_STATUSES = ["pending", "resolved", "cancelled", "expired"] as const;
export type InterruptStatus = (typeof INTERRUPT_STATUSES)[number];

/** A resolved interrupt's answer. */
export const INTERRUPT_DECISIONS = ["approved", "rejected", "done_by_person"] as const;
export type InterruptDecision = (typeof INTERRUPT_DECISIONS)[number];

const QuestionIdSchema = z.string().min(1).max(80);
export const ASK_USER_TOOL = "ask_user";
export const CLAUDE_QUESTION_TOOL = "AskUserQuestion";
const QuestionSchema = z.object({
  id: QuestionIdSchema,
header: z.string().max(60).optional().describe("Short heading shown above the question."),
question: z.string().min(1).max(500).describe("The question the person needs to answer."),
detail: z.string().max(1000).optional().describe("Extra context the person needs to answer."),
  isSecret: z.boolean().optional().describe("Mask a private reply, such as a one-time code."),
  options: z.array(z.object({
label: z.string().min(1).max(80).describe("Option label shown to the person."),
description: z.string().max(200).optional().describe("Explain what choosing this option does."),
}).strict()).max(4).optional().describe("Choices to offer. Omit to ask for a free-text reply."),
}).strict();

const uniqueQuestionIds = (questions: readonly { id: string }[]) =>
  new Set(questions.map(({ id }) => id)).size === questions.length;

const InterruptQuestionSchema = QuestionSchema.extend({ multiSelect: z.boolean().optional() });

export const InterruptQuestionsSchema = z.array(InterruptQuestionSchema).min(1).max(4)
  .refine(uniqueQuestionIds, "Question IDs must be unique");
export type InterruptQuestions = z.infer<typeof InterruptQuestionsSchema>;

export const AskUserArgsSchema = z.object({
questions: z.array(QuestionSchema.partial({ id: true })).min(1).max(3).describe("One to three questions to show together."),
}).strict().transform(({ questions }) => ({
  questions: questions.map((question, index) => ({ ...question, id: question.id ?? `q${index + 1}` })),
})).refine(({ questions }) => uniqueQuestionIds(questions), "Question IDs must be unique");

export const QUESTION_ANSWER_MAX_LENGTH = 2000;
const AnswerTextSchema = z.string().trim().min(1).max(QUESTION_ANSWER_MAX_LENGTH);
const QuestionAnswersSchema = z.array(z.object({
  questionId: QuestionIdSchema,
  answer: z.union([AnswerTextSchema, z.array(AnswerTextSchema).min(1).max(5), z.null()]),
}).strict()).min(1).max(4);

export const AnswerQuestionBodySchema = z.union([
  z.object({ answers: QuestionAnswersSchema }).strict(),
  z.object({ skipped: z.literal(true) }).strict(),
  AnswerConfirmBodySchema,
]);
export type AnswerQuestionBody = z.infer<typeof AnswerQuestionBodySchema>;

export type InterruptQuestionAnswer =
  | { status: "answered"; answers: z.infer<typeof QuestionAnswersSchema> }
  | ConfirmAnswer
  | { status: "saved" }
  | { status: "skipped" };

export type CliQuestionResult =
  | { status: "answered"; answers: Array<{ questionId: string; question: string; answer: string | string[] }> }
  | { status: "skipped" }
  | { status: "expired" };

export type CliInputResult = CliQuestionResult | ConfirmAnswer | { status: "saved" };

export type CliInputPrompt = { question: InterruptQuestions } | { confirmBlock: ConfirmBlock } | { secretPrompt: ProtectedSecretPrompt };

/**
 * What OwnBot puts in AG-UI Interrupt.metadata.ownbot: the meaning and origin of an interrupt.
 * react-ag-ui 0.0.66 keeps only `metadata` of an interrupt (it drops subagentRunId), so everything
 * a client needs to place or label one goes here. All fields but `kind` are optional: an OwnBot
 * tool approval names the tool call; an external agent's own approval ("remote_approval")
 * or one raised inside a subagent also carries the subagent chain.
 */
export const InterruptOriginSchema = z
  .object({
    kind: z.enum(INTERRUPT_KINDS),
    botId: z.string().optional(),
    threadId: z.string().optional(),
    runId: z.string().optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    /** A connector tool's own name, when `toolName` may be a shortened one. */
    originalToolName: z.string().optional(),
    /** kind hand_off: why the person does it themselves. */
    handOffReason: z.string().optional(),
    skillPreview: SkillApprovalPreviewSchema.optional(),
    subagentRunId: z.string().optional(),
    parentSubagentRunId: z.string().optional(),
    parentToolCallId: z.string().optional(),
  })
  .strict();

export type InterruptOrigin = z.infer<typeof InterruptOriginSchema>;

/** Longest reason a person may give with an approval answer, in UTF-16 code units. */
export const APPROVAL_REASON_MAX_LENGTH = 500;

/** The payload of a "resolved" answer to a tool approval (AG-UI ResumeEntry.payload). */
export const ApprovalAnswerSchema = z
  .object({
    approved: z.boolean(),
    reason: z.string().max(APPROVAL_REASON_MAX_LENGTH).optional(),
  })
  .strict();

/**
 * external_effects.status: the ledger of a tool call with side effects. A call is recorded
 * "intended" (waiting for approval) or straight "executing" (allowed at once); executing ends
 * completed, failed, or uncertain (the process died while it ran: never replayed).
 */
export const EFFECT_STATUSES = [
  "intended",
  "approved",
  "denied",
  "done_by_person",
  "expired",
  "executing",
  "completed",
  "failed",
  "uncertain",
] as const;
export type EffectStatus = (typeof EFFECT_STATUSES)[number];

/** The statuses an effect is recorded with. */
export const INITIAL_EFFECT_STATUSES = ["intended", "executing"] as const satisfies readonly EffectStatus[];

/**
 * Allowed status changes; denied, done_by_person, expired, completed, failed and uncertain are final. An approved
 * effect is denied when the policy refuses it at run time (a deny rule added after the approval).
 */
export const EFFECT_TRANSITIONS: Readonly<Record<EffectStatus, readonly EffectStatus[]>> = {
  intended: ["approved", "denied", "expired", "done_by_person"],
  approved: ["executing", "denied"],
  denied: [],
  done_by_person: [],
  expired: [],
  // denied: the call found it is no longer authorized before anything left.
  executing: ["completed", "failed", "uncertain", "denied"],
  completed: [],
  failed: [],
  uncertain: [],
};
