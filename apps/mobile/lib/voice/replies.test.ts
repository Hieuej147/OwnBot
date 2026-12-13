import type { ThreadMessage } from "@assistant-ui/react-native";
import { expect, test } from "vitest";
import { lastPersonIndex, repliesAfter, turnIndex } from "./replies";

const message = (id: string, role: "user" | "assistant", text: string, custom = {}) => ({
  id, role, content: [{ type: "text", text }], metadata: { custom }, status: { type: "complete", reason: "stop" },
}) as unknown as ThreadMessage;

test("finds the spoken turn by its mark, then reads only its answers", () => {
  const messages = [message("u1", "user", "Old"), message("a1", "assistant", "Old answer"),
    message("u2", "user", "Now", { voiceCallTurn: "turn" }), message("a2", "assistant", "First"), message("b", "user", "From a bot", { botMessage: {} }),
    message("a3", "assistant", "Second"), message("u3", "user", "Next"), message("a4", "assistant", "Later")];
  const anchor = turnIndex(messages, { id: "turn" });
  expect(anchor).toBe(2);
  expect(repliesAfter(messages, anchor).map(({ text }) => text)).toEqual(["First", "Second"]);
  expect(turnIndex(messages, { id: "u2" })).toBe(2);
  expect(turnIndex(messages, undefined)).toBe(-1);
  expect(lastPersonIndex(messages)).toBe(6);
});
