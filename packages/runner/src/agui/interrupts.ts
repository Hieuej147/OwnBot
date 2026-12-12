import type { SkillApprovalPreview, WireInterrupt } from "@ownbot/contracts";

/**
 * The answer a tool approval takes, as AG-UI's tool-approval schema: react-ag-ui 0.0.66 shows
 * Approve/Reject on the tool card only for this shape (tool-approval.ts isGate). The server checks
 * the payload itself (reason length included): a schema keyword like maxLength would make the
 * client fall back to a bespoke card.
 */
export const APPROVAL_RESPONSE_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "object",
  properties: { approved: { type: "boolean" }, reason: { type: "string" } },
  required: ["approved"],
});

/**
 * A pending tool approval as the client receives it, live in RUN_FINISHED and from the messages
 * API alike: built from the stored interrupt and the stored tool call only, so both are the same.
 * A remote_approval (an external agent's own call) has the same shape, so the tool card
 * asks the same way; its message is OwnBot's, never the agent's text, and the agent's interrupt id
 * never leaves the server.
 */
export function approvalInterrupt(input: {
  id: string;
  kind?: "approval_required" | "remote_approval";
  botId: string;
  threadId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  originalToolName?: string | null | undefined;
  /** A hand-off (kind "hand_off" when set): why the person does it themselves. */
  handOffReason?: string | null | undefined;
  skillPreview?: SkillApprovalPreview | null | undefined;
  expiresAt: Date;
  subagentRunId?: string | null;
  parentSubagentRunId?: string | null;
  parentToolCallId?: string | null;
}): WireInterrupt {
  const kind = input.handOffReason ? "hand_off" : (input.kind ?? "approval_required");
  const message = kind === "hand_off"
    ? `Please do this yourself (${input.toolName}): ${input.handOffReason}`
    : kind === "remote_approval" ? `Allow the agent to run ${input.toolName}?` : `Allow the assistant to run ${input.toolName}?`;
  return {
    id: input.id,
    reason: "tool_call",
    message,
    toolCallId: input.toolCallId,
    responseSchema: APPROVAL_RESPONSE_SCHEMA,
    expiresAt: input.expiresAt.toISOString(),
    metadata: {
      ownbot: {
        kind,
        botId: input.botId,
        threadId: input.threadId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        ...(input.originalToolName ? { originalToolName: input.originalToolName } : {}),
        ...(input.handOffReason ? { handOffReason: input.handOffReason } : {}),
        ...(input.skillPreview ? { skillPreview: input.skillPreview } : {}),
        ...(input.subagentRunId ? { subagentRunId: input.subagentRunId } : {}),
        ...(input.parentSubagentRunId ? { parentSubagentRunId: input.parentSubagentRunId } : {}),
        ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
      },
    },
  };
}
