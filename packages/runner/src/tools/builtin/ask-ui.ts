import { ASK_UI_TOOL, AskUiArgsSchema } from "@ownbot/contracts";
import { defineTool } from "../define-tool.ts";
import { QuestionPending } from "./ask-user.ts";

export const askUi = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "ui",
  name: ASK_UI_TOOL,
  description: 'Ask the person to approve an action or review a draft in a confirm card. Put the draft in preview. The card waits for an action and returns {status:"answered", actionId, values}, or {status:"answered", actionId:"_text", text} for a written reply. It returns {status:"skipped"} or {status:"expired"} when unanswered. Use ask_user for questions and choices.',
  inputSchema: AskUiArgsSchema,
  intent: "read",
  describe: () => ({}),
  async execute({ block }, permit, context) {
    context.redeem(permit);
    return new QuestionPending(context.toolCallId, { confirmBlock: block });
  },
});
