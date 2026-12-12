import { createReasoningGate } from "@ownbot/contracts";
import { touchedMessageContents } from "@ownbot/core";
import { type Db, recoverExpiredRunLeases } from "@ownbot/db";

export function recoverWorkerLeases(db: Db, userId?: string) {
  return recoverExpiredRunLeases(db, {
    userId, project: touchedMessageContents,
    repair(events, now) {
      const gate = createReasoningGate(undefined, { metadata: "trusted" });
      for (const event of events) {
        if (event.payload && typeof event.payload === "object") gate(event.payload as { type: string });
      }
      return gate({ type: "RUN_ERROR", timestamp: now.getTime() }).slice(0, -1).map((frame) => ({ runId: events[0]!.runId, type: frame.type, payload: frame }));
    },
  });
}
