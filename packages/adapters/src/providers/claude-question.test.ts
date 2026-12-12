import { expect, test, vi } from "vitest";
import { answerClaudeQuestion } from "./claude-question.ts";

const options = [{ label: "Red", description: "Warm", preview: "A sample" }, { label: "Blue", description: "Cool" }];
const input = {
  questions: [
    { header: "Colours", question: "Which colours?", options, multiSelect: true },
    ...["second", "third", "fourth"].map((label) => ({ header: label, question: `The ${label} choice?`, options, multiSelect: false })),
  ],
};

test("maps four native questions to card fields and returns SDK answers by question text", async () => {
  const result = await answerClaudeQuestion(input, new AbortController().signal, async (questions) => {
    expect(questions).toEqual(input.questions.map(({ options, ...question }, index) => ({
      ...question, id: `q${index + 1}`, options: options.map(({ label, description }) => ({ label, description })),
    })));
    return { status: "answered", answers: questions.map(({ id, question }, index) => ({
      questionId: id, question, answer: index === 0 ? ["Red", "Blue"] : "My own answer",
    })) };
  });
  expect(result).toEqual({ behavior: "allow", updatedInput: { ...input, answers: {
    "Which colours?": "Red, Blue", "The second choice?": "My own answer",
    "The third choice?": "My own answer", "The fourth choice?": "My own answer",
  } } });
});

test.each(["skipped", "expired", "cancelled"] as const)("denies a native question that is %s", async (status) => {
  const controller = new AbortController();
  const result = await answerClaudeQuestion(input, controller.signal, async () => {
    if (status !== "cancelled") return { status };
    controller.abort();
    return undefined;
  });
  expect(result).toEqual({ behavior: "deny", message: expect.stringContaining(status) });
});

test("a skipped step has an empty SDK answer beside the supplied answers", async () => {
  const result = await answerClaudeQuestion(input, new AbortController().signal, async ([first]) => ({
    status: "answered", answers: [{ questionId: first!.id, question: first!.question, answer: "Blue" }],
  }));
  expect(result).toMatchObject({ behavior: "allow", updatedInput: { answers: {
    "Which colours?": "Blue", "The second choice?": "", "The third choice?": "", "The fourth choice?": "",
  } } });
});

test("rejects more than four questions or duplicate question text before opening a card", async () => {
  const ask = vi.fn();
  for (const questions of [[...input.questions, input.questions[0]], [input.questions[0], input.questions[0]]]) {
    expect(await answerClaudeQuestion({ questions }, new AbortController().signal, ask)).toMatchObject({ behavior: "deny" });
  }
  expect(ask).not.toHaveBeenCalled();
});
