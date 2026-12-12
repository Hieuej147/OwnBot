import { expect, test } from "vitest";
import { AnswerConfirmBodySchema, AskUiArgsSchema, CONFIRM_TEXT_ACTION, ConfirmBlockSchema, confirmAnswer } from "./confirm-card.ts";

const card = {
  type: "confirm",
  title: "Choose a format",
  fields: [{ label: "Summary", value: "Three findings" }, { label: "Format", select: "report.format_1", options: ["Table", "List"] }],
  actions: [{ id: "export:v1", label: "Export", style: "primary" }],
};

test("a card accepts only offered actions and all of its select fields", () => {
  const { block } = AskUiArgsSchema.parse({ block: card });
  const answer = AnswerConfirmBodySchema.parse({ actionId: "export:v1", values: { "report.format_1": "Table" } });
  expect(confirmAnswer(block, answer)).toEqual({ status: "answered", ...answer });
  expect(confirmAnswer(block, { actionId: "export:v1", values: {} })).toBeUndefined();
  expect(confirmAnswer(block, { actionId: "export:v1", values: { "report.format_1": "Unknown" } })).toBeUndefined();
  expect(confirmAnswer(block, { actionId: "unknown", values: { "report.format_1": "List" } })).toBeUndefined();
});

test("ambiguous identifiers and select choices are rejected and free text is still accepted", () => {
  expect(ConfirmBlockSchema.safeParse({ ...card, actions: [...card.actions, ...card.actions] }).success).toBe(false);
  expect(ConfirmBlockSchema.safeParse({ ...card, fields: [{ label: "Format", select: "format", options: ["List", " List "] }] }).success).toBe(false);
  const fallback = AnswerConfirmBodySchema.parse({ actionId: CONFIRM_TEXT_ACTION, text: "  Use the default.  " });
  expect(confirmAnswer(ConfirmBlockSchema.parse(card), fallback)).toEqual({ status: "answered", actionId: CONFIRM_TEXT_ACTION, text: "Use the default." });
});
