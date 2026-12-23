import { REPORT_ROUTINE_OUTCOME_TOOL, RoutineOutcomeSchema } from "@ownbot/contracts";
import { recordRoutineOutcome } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";

export const reportRoutineOutcome = defineTool({
  surfaces: ["task", "routine"],
  area: "schedules",
  name: REPORT_ROUTINE_OUTCOME_TOOL,
  description: "Report the result of this routine. Finish quietly if there is no useful update. The routine's notification preferences still apply.",
  inputSchema: RoutineOutcomeSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(outcome, permit, context) {
    if (context.initiator !== "routine") throw new ToolRefusedError("Only routine runs may report an outcome.");
    context.signal.throwIfAborted();
    context.redeem(permit);
    const { db, userId, threadId, runId, effect } = context;
    if (!await recordRoutineOutcome(db, { userId, threadId, runId }, outcome, effect?.lease)) {
      throw new ToolRefusedError("The routine run can no longer report an outcome.");
    }
    return { recorded: true };
  },
});
