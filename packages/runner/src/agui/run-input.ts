import { ApprovalAnswerSchema, RunSubmissionSchema, VoiceTurnSchema, type Attachment, type BotMessageOrigin } from "@ownbot/contracts";
import type { ResumeAnswer } from "@ownbot/db";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RunInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunInputError";
  }
}

export interface ParsedUserMessage {
  id: string;
  text: string;
  /** Set only by bot dispatch (never from client input): the teammate that sent this message. */
  botMessage?: BotMessageOrigin;
  attachments?: Attachment[];
  /** Set only by OwnBot itself (a bot's welcome, never client input): a message people never see. */
  setup?: true;
  voice?: true;
}

/**
 * One answer to a pending interrupt (AG-UI ResumeEntry): "resolved" with {approved, reason?}, or
 * "cancelled" without a payload. `entry` is the answer as logged in RUN_STARTED.input.resume.
 */
export interface ParsedResume extends ResumeAnswer {
  entry: { interruptId: string; status: "resolved" | "cancelled"; payload?: { approved: boolean; reason?: string } };
}

export interface ParsedRunInput {
  threadId: string;
  runId: string;
  userMessages: ParsedUserMessage[];
  droppedNonUser: number;
  /** The answers to the thread's pending interrupts; null when the input has none. */
  resume: ParsedResume[] | null;
}

function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (part && typeof part === "object" && "type" in part && part.type === "text") {
      const value = (part as { text?: unknown }).text;
      if (typeof value === "string") text += value;
    }
  }
  return text;
}

export function parseRunInput(raw: unknown): ParsedRunInput {
  const parsed = RunSubmissionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RunInputError("invalid RunAgentInput body");
  }

  const { threadId, runId, messages } = parsed.data;
  const resume = parseResume(parsed.data.resume);
  const voice = VoiceTurnSchema.safeParse((parsed.data.forwardedProps as { runConfig?: { voice?: unknown } } | undefined)?.runConfig?.voice);
  if (!voice.success) throw new RunInputError("invalid voice turn flag");
  if (voice.data && resume?.some(({ answer }) => answer !== "cancelled")) {
    throw new RunInputError("voice turns cannot answer approvals");
  }
  if (!UUID_PATTERN.test(threadId)) {
    throw new RunInputError(`threadId must be a uuid: ${threadId}`);
  }
  if (!UUID_PATTERN.test(runId)) {
    throw new RunInputError(`runId must be a uuid: ${runId}`);
  }

  const seen = new Set<string>();
  const userMessages: ParsedUserMessage[] = [];
  let droppedNonUser = 0;

  for (const message of messages) {
    if (message.role !== "user") {
      droppedNonUser += 1;
      continue;
    }
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    userMessages.push({ id: message.id, text: toText(message.content) });
  }

  const latest = userMessages.at(-1);
  if (voice.data && latest) latest.voice = true;
  return { threadId, runId, userMessages, droppedNonUser, resume };
}

/**
 * Reads RunAgentInput.resume strictly: a "resolved" payload is exactly
 * {approved, reason?} with a short reason, a "cancelled" one carries none, and no interrupt is
 * answered twice. Entry metadata is ignored. An empty list is no answer.
 */
function parseResume(entries: Array<{ interruptId: string; status: "resolved" | "cancelled"; payload?: unknown }> | undefined): ParsedResume[] | null {
  if (!entries || entries.length === 0) return null;
  const seen = new Set<string>();
  return entries.map((entry) => {
    const key = entry.interruptId.toLowerCase();
    if (seen.has(key)) throw new RunInputError("invalid resume: an interrupt is answered twice");
    seen.add(key);
    if (entry.status === "cancelled") {
      if (entry.payload !== undefined) throw new RunInputError("invalid resume: a cancelled answer has no payload");
      return { interruptId: entry.interruptId, answer: "cancelled", entry: { interruptId: entry.interruptId, status: "cancelled" } };
    }
    const payload = ApprovalAnswerSchema.safeParse(entry.payload);
    if (!payload.success) throw new RunInputError("invalid resume: the payload must be {approved, reason?}");
    return {
      interruptId: entry.interruptId,
      answer: payload.data.approved ? "approved" : "rejected",
      entry: { interruptId: entry.interruptId, status: "resolved", payload: payload.data },
    };
  });
}
