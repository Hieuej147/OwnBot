/**
 * Answers to approvals asked from inside a subagent. assistant-ui renders a subagent's messages in
 * a readonly thread, where a card's own respondToApproval does nothing, so those answers go
 * through react-ag-ui's public submitInterruptResponses instead. That call needs an answer for
 * every open interrupt of the run at once: the answers wait here until the last one is given,
 * then all are sent together, each with an {approved} payload.
 */

export interface OpenInterrupt {
  id: string;
}

export interface ResumeEntry {
  interruptId: string;
  status: "resolved";
  payload: { approved: boolean };
}

/** "waiting": noted, other approvals of the run still have no answer; "sent": all were sent. */
export type BatchOutcome = "waiting" | "sent";

export interface ApprovalBatch {
  /** Notes the answer to `interruptId` and sends the whole batch once every open interrupt has one. */
  answer(input: {
    open: readonly OpenInterrupt[];
    interruptId: string;
    approved: boolean;
    submit: (entries: readonly ResumeEntry[]) => Promise<void>;
  }): Promise<BatchOutcome>;
  /** The answer noted for `interruptId` and not yet sent, if any. */
  noted(interruptId: string): boolean | undefined;
}

export function createApprovalBatch(): ApprovalBatch {
  const answers = new Map<string, boolean>();
  return {
    async answer({ open, interruptId, approved, submit }) {
      answers.set(interruptId, approved);
      if (!open.every((interrupt) => answers.has(interrupt.id))) return "waiting";
      const entries = open.map((interrupt): ResumeEntry => ({
        interruptId: interrupt.id,
        status: "resolved",
        payload: { approved: answers.get(interrupt.id)! },
      }));
      try {
        await submit(entries);
      } catch (error) {
        // Not sent: this answer can be given again; the others stay noted.
        answers.delete(interruptId);
        throw error;
      }
      for (const interrupt of open) answers.delete(interrupt.id);
      return "sent";
    },
    noted: (interruptId) => answers.get(interruptId),
  };
}

/** OwnBot's fields on an interrupt it sent (metadata.ownbot, contracts InterruptOriginSchema). */
const ownbotOf = (interrupt: { metadata?: Record<string, unknown> | undefined }): Record<string, unknown> | undefined => {
  const ownbot = interrupt.metadata?.ownbot;
  return typeof ownbot === "object" && ownbot !== null ? (ownbot as Record<string, unknown>) : undefined;
};

/** Asked from inside a subagent: its card is in a readonly thread, so the batch answers it. */
export const asksFromSubagent = (interrupt: { metadata?: Record<string, unknown> | undefined }): boolean =>
  typeof ownbotOf(interrupt)?.subagentRunId === "string";

/**
 * An external agent's own approval (remote_approval): the agent asks whatever OwnBot's rules say,
 * so "Always allow" (an OwnBot rule) would change nothing and is not offered.
 */
export const isAgentApproval = (interrupt: { metadata?: Record<string, unknown> | undefined }): boolean =>
  ownbotOf(interrupt)?.kind === "remote_approval";

/** The answers of this tab, shared by every card: one run's open interrupts are one batch. */
export const approvalBatch = createApprovalBatch();

/** A hand-off (Approvals): the person does the action themselves; nothing of OwnBot runs it. */
export const isHandOff = (interrupt: { metadata?: Record<string, unknown> | undefined }): boolean =>
  ownbotOf(interrupt)?.kind === "hand_off";
