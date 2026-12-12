import { expect, test } from "vitest";
import { AnswerConfirmBodySchema, AskUiArgsSchema, confirmAnswer } from "./confirm-card.ts";

const block = AskUiArgsSchema.parse({ block: {
  type: "confirm", title: "Post the draft?", preview: "Ready for review.",
  fields: [{ label: "To", value: "The team" }, { label: "Channel", select: "group:channel-1.name", options: ["General", "Announcements"] }],
  actions: [{ id: "publish", label: "Publish", style: "danger", confirm: true }, { id: "save", label: "Keep draft" }],
} }).block;

test.each(["", "_text", "__proto__", "space here", "a/b", "a\n", "a".repeat(65)])("rejects invalid card ID %j", (id) => {
  expect(AskUiArgsSchema.safeParse({ block: { ...block, actions: [{ id, label: "Go" }] } }).success).toBe(false);
  expect(AskUiArgsSchema.safeParse({ block: { ...block, fields: [{ label: "Pick", select: id, options: ["One"] }] } }).success).toBe(false);
});

test("accepts four uniquely named buttons and refuses empty or ambiguous controls", () => {
  const actions = ["a", "b", "c", "d"].map((id) => ({ id, label: id }));
  expect(AskUiArgsSchema.safeParse({ block: { ...block, actions } }).success).toBe(true);
  for (const invalid of [[], [...actions, { id: "e", label: "e" }], [actions[0], actions[0]]]) {
    expect(AskUiArgsSchema.safeParse({ block: { ...block, actions: invalid } }).success).toBe(false);
  }
  expect(AskUiArgsSchema.safeParse({ block: { ...block, fields: [block.fields![1], block.fields![1]] } }).success).toBe(false);
});

test("returns only offered actions and values, or a free-text answer", () => {
  const body = { actionId: "publish", values: { "group:channel-1.name": "Announcements" } };
  expect(confirmAnswer(block, AnswerConfirmBodySchema.parse(body))).toEqual({ status: "answered", ...body });
  for (const invalid of [
    { ...body, actionId: "unknown" }, { ...body, values: {} },
    { ...body, values: { "group:channel-1.name": "Unknown" } }, { ...body, values: { ...body.values, extra: "General" } },
  ]) expect(confirmAnswer(block, AnswerConfirmBodySchema.parse(invalid))).toBeUndefined();
  const text = AnswerConfirmBodySchema.parse({ actionId: "_text", text: " Send it tomorrow. " });
  expect(confirmAnswer(block, text)).toEqual({ status: "answered", actionId: "_text", text: "Send it tomorrow." });
  expect(AnswerConfirmBodySchema.safeParse({ actionId: "_text", values: {} }).success).toBe(false);
});
