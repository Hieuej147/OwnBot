import { ASK_USER_TOOL, AskUserArgsSchema, type CliInputPrompt } from "@ownbot/contracts";
import { defineTool } from "../define-tool.ts";

export class QuestionPending {
  constructor(readonly toolCallId: string, readonly prompt: CliInputPrompt, readonly originalToolName?: string) {}
}

export function isQuestionPending(value: unknown): value is QuestionPending {
  return value instanceof QuestionPending;
}

export const askUser = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "ui",
  name: ASK_USER_TOOL,
  description: "Ask the person 1–3 short questions and wait for the answers. Use this tool when you need a clarification or a choice instead of asking in a normal message. In a group, the question appears there for the person to answer.",
  inputSchema: AskUserArgsSchema,
  intent: "read",
  describe: () => ({}),
  async execute({ questions }, permit, context) {
    context.redeem(permit);
    return new QuestionPending(context.toolCallId, { question: questions });
  },
});
