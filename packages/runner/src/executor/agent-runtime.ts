import type { BaseEvent, ContentPart, ImagePart } from "@ag-ui/core";
import type { ActionPermit } from "@ownbot/adapter-kit";
import type { A2uiUserAction, InternalMessageRole, RoutineHookPayload, StoredProviderState, StoredToolCall, ThinkingLevel, MemoryContext } from "@ownbot/contracts";
import type { GovernedToolSet } from "../tools/governed.ts";
import type { CliRunAccess } from "./cli-runtime.ts";
import type { EnabledSkill } from "@ownbot/db";
import type { RunContextCompaction } from "./context-compaction.ts";

export const MEMORY_REVIEW_GUIDANCE = "While background memory review is enabled for the current turn, apply any correction to how you handle a recurring kind of task. The review will retain durable corrections. Use remember for the correction only if the person asks you to save it.";

/**
 * Receives a runtime's AG-UI frames one at a time; resolves once the frame is handled, so a
 * runtime that awaits it is held back while the run's log catches up (backpressure).
 */
export type FrameSink = (frame: BaseEvent) => Promise<void>;

export interface RunMessage {
  id: string;
  role: InternalMessageRole;
  /** The message's text; for a tool message, the tool's result. */
  text: string;
  /** A user message supplied by OwnBot for the bot's first turn. */
  setup?: true;
  /** Opted-in attachment bytes, held only for this remote run. */
  remoteAttachments?: ContentPart[];
  /** Assistant: the run that wrote it. */
  runId?: string;
  /** Assistant: the tool calls it made. */
  toolCalls?: StoredToolCall[];
  /** Tool: the call it answers, and why it has no result when it has none. */
  toolCallId?: string;
  toolError?: string;
  /**
   * What providers or agents asked to get back, with who gave it: a runtime sends
   * an entry back only to that same source.
   */
  providerState?: StoredProviderState[];
}

/** One LLM call for the usage ledger; token counts are null when the provider reported none. */
export interface LlmCallUsage {
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

/** One entry of the usage a remote agent reported with its terminal (AG-UI TokenUsage, checked by the ingress). */
export interface RunUsage {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** The dial proceeds only when policy allows it immediately. A deny or ask refuses the dial. */
export class DialRefusedError extends Error {
  constructor() {
    super("dialling the remote agent was refused");
    this.name = "DialRefusedError";
  }
}

/** How a remote runtime gets to dial: through the gateway, like a tool. */
export interface DialGovernor {
  /**
   * Decides and audits one dial of `host` (action remote_agent, intent fetch, the run's
   * initiator), committed before anything is dialled, then runs `dial` with its permit. Rejects
   * with DialRefusedError on deny or ask; a dial that throws is audited (action.failed) and rethrown.
   */
  govern<T>(host: string, dial: (permit: ActionPermit) => Promise<T>): Promise<T>;
  /** ActionGateway.redeem: a dial calls it with its permit before it opens a connection. */
  redeem(permit: ActionPermit): void;
}

export interface RunInput {
  threadId: string;
  runId: string;
  messages: RunMessage[];
  /** The bot's system prompt; absent or blank sends no system message. */
  instructions?: string;
  /** Fixed host guidance for this turn, including when the CLI resumes a session. */
  turnInstruction?: string;
  /** An assistant-only turn with no model tools and no persistent CLI session. */
  noTools?: true;
  /** The bot's model; absent uses the runtime's configured default. */
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  untrustedPayload?: RoutineHookPayload;
  /** Aborted when the run is stopped (RunRegistry.stop); the runtime then ends with RUN_ERROR cancelled. */
  signal?: AbortSignal;
  /** The tools the model may call in this run, every call governed; absent offers none. */
  tools?: GovernedToolSet;
  /**
   * Records one LLM call in the usage ledger, once per call sent to the provider, whatever its
   * outcome. Never rejects and settles within a bounded time, so a runtime can await it.
   */
  recordLlmCall?: (call: LlmCallUsage) => Promise<void>;
  /** Worker authority is rechecked before each provider call, including tool follow-ups. */
  beforeLlmCall?: () => Promise<void>;
  /**
   * Remote runtimes only: records the usage the remote reported for one dial (null: it reported
   * none), one "run" row per entry. Never rejects and settles within a bounded time.
   */
  recordRunUsage?: (usage: readonly RunUsage[] | null) => Promise<void>;
  /** Remote runtimes only: governs each dial. */
  dial?: DialGovernor;
  surfaceAction?: A2uiUserAction;
  remoteA2ui?: boolean;
  remoteContext?: Partial<Record<"name" | "guidance" | "memory" | "skills", string>>;
  remoteToolMedia?: ReadonlyMap<string, ImagePart>;
  remoteCompaction?: { key: string; summary: string };
  remotePurpose?: "chat" | "control";
  onRemoteActivity?: () => void;
  takeRemoteSteers?: () => Promise<boolean>;
  /** Server-owned tools executed after the remote finishes a successful POST. */
  remoteTools?: {
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    preview?(toolCallId: string, toolName: string, delta: string): void;
    execute(toolCallId: string, raw: string | null): Promise<boolean | "waiting">;
    messages(): Promise<RunMessage[]>;
  };
  /** Remote runtimes only: the person's answers to the agent's own approvals, under the agent's ids. */
  resume?: RemoteResume[];
  cli?: CliRunAccess;
  skills?: readonly EnabledSkill[];
  contextCompaction?: RunContextCompaction;
  /** CLI handoff data for a private chat. */
  loadHistoryWorkSteps?: () => Promise<string[]>;
  /**
   * The bot's saved-memory block: `current` is what it should know now,
   * `delivered` what its CLI session already holds (null: send all of it). Absent for a remote
   * agent and for group work.
   */
  memory?: { current: MemoryContext; delivered: MemoryContext | null };
  /** The full, redacted binding memory list for a Slack or Teams turn. */
  messagingMemoryBlock?: string;
}

/** An AG-UI ResumeEntry for a remote agent: its own interrupt id, the answer as the server checked it. */
export interface RemoteResume {
  interruptId: string;
  status: "resolved" | "cancelled";
  payload?: { approved: boolean; reason?: string };
}

/** What a thread title is written from: the thread's first exchange, already cut short. */
export interface TitleInput {
  threadId: string;
  /** The run whose completion asked for the title; the usage row is booked on it. */
  runId: string;
  /** The thread's first user message. */
  userText: string;
  /** The start of the assistant's reply; may be empty. */
  replyText: string;
  /** The model to ask; absent uses the runtime's configured default. */
  modelId?: string;
  /** Records the call in the usage ledger, as RunInput.recordLlmCall. */
  recordLlmCall?: (call: LlmCallUsage) => Promise<void>;
}

/**
 * One short model call outside a run's turn, with no tools: a fixed instruction and data. The
 * channel lead's routing choice uses it.
 */
export interface CompleteInput {
  /** The thread and run id the usage row is booked on. */
  threadId: string;
  runId: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  /** The model to ask; absent uses the runtime's configured default. */
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  recordLlmCall?: (call: LlmCallUsage) => Promise<void>;
}

/**
 * What runs a bot's turn. The executor sends RUN_STARTED and owns the run's
 * outcome; the runtime only sends frames, and every frame goes through the executor.
 */
export interface AgentRuntime {
  /** Sends the run's frames after RUN_STARTED, ending with RUN_FINISHED or RUN_ERROR. */
  run(input: RunInput, frames: FrameSink): Promise<void>;
  /**
   * One short model call that answers with a title for the thread, as the model wrote it (the
   * caller cleans it). Throws when the call fails or is refused. Absent: the runtime writes no titles.
   */
  title?(input: TitleInput): Promise<string>;
  /** One short call with no tools that answers as the model wrote it. Absent: the runtime offers none. */
  complete?(input: CompleteInput): Promise<string>;
}
