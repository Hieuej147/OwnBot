import type { ActionCheck, ActionGateway, ActionScope } from "@ownbot/adapter-kit";
import { PROVIDER_SESSION_TOOL, REMOTE_AGENT_TOOL } from "@ownbot/contracts";
import { ActionRefusedError } from "../gateway/gateway.ts";

/** Provider transport still uses normal policy. Every model tool is refused before it can run. */
export function taskNoticeGateway(gateway: ActionGateway): ActionGateway {
  const transport = (action: ActionCheck) => action.toolCallId === null && action.intent === "fetch" &&
    (action.tool === PROVIDER_SESSION_TOOL || action.tool === REMOTE_AGENT_TOOL);
  const refuse = async (scope: ActionScope, action: ActionCheck) => gateway.refuseUnknownTool(scope, {
    tool: action.tool, toolCallId: action.toolCallId ?? crypto.randomUUID(),
  });
  return {
    async check(scope, action) {
      if (transport(action)) return gateway.check(scope, action);
      await refuse(scope, action);
      return false;
    },
    async govern(scope, action) {
      if (transport(action)) return gateway.govern(scope, action);
      const { auditId } = await refuse(scope, action);
      throw new ActionRefusedError(action.tool, "unknown_tool", auditId, "Task notices cannot use tools.");
    },
    refuseUnknownTool: (scope, call) => gateway.refuseUnknownTool(scope, call),
    redeem: (permit) => gateway.redeem(permit),
  };
}
