import { AnswerSecretBodySchema, type AnswerSecretBody } from "@ownbot/contracts";

export function createSecretDraft() {
  let value = "";
  return {
    write(text: string) { value = text; },
    clear() { value = ""; },
    take(skip: boolean, clearInput: () => void): AnswerSecretBody | undefined {
      const current = value;
      value = "";
      clearInput();
      return AnswerSecretBodySchema.safeParse(skip ? { skipped: true } : { value: current }).data;
    },
  };
}
