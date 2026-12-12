import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { AskUserQuestionOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import { InterruptQuestionsSchema, type CliQuestionResult, type InterruptQuestions } from "@ownbot/adapter-kit";

export async function answerClaudeQuestion(
  input: Record<string, unknown>,
  signal: AbortSignal,
  ask: (questions: InterruptQuestions) => Promise<CliQuestionResult | undefined>,
): Promise<PermissionResult> {
  const deny = (message: string): PermissionResult => ({ behavior: "deny", message });
  const stopped = () => deny("The question was cancelled before it could be answered.");
  if (signal.aborted) return stopped();
  if (!Array.isArray(input.questions) || input.questions.length === 0 || input.questions.length > 4) {
    return deny("The questions Claude sent were invalid.");
  }
  const mapped = input.questions.map((item: unknown, index) => {
    if (typeof item !== "object" || item === null) return item;
    const { header, question, options, multiSelect } = item as Record<string, unknown>;
    return {
      id: `q${index + 1}`, header, question, multiSelect,
      options: Array.isArray(options) ? options.map((option: unknown) => {
        if (typeof option !== "object" || option === null) return option;
        const { label, description } = option as Record<string, unknown>;
        return { label, description };
      }) : options,
    };
  });
  const parsed = InterruptQuestionsSchema.safeParse(mapped);
  if (!parsed.success || new Set(parsed.data.map(({ question }) => question)).size !== parsed.data.length) {
    return deny("The questions Claude sent were invalid.");
  }
  const result = await ask(parsed.data);
  if (signal.aborted) return stopped();
  if (!result) return deny("OwnBot could not show the question.");
  if (result.status === "expired") return deny("The question expired before the person answered.");
  if (result.status === "skipped") return deny("The person skipped the question.");
  const byId = new Map(result.answers.map(({ questionId, answer }) => [questionId, typeof answer === "string" ? answer : answer.join(", ")]));
  const answers: AskUserQuestionOutput["answers"] = Object.fromEntries(parsed.data.map(({ id, question }) => [question, byId.get(id) ?? ""]));
  return { behavior: "allow", updatedInput: { ...input, answers } };
}
