import { expect, test } from "vitest";
import { unsentText } from "./unsent-message";

const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] });
const reply = { id: "reply", role: "assistant", content: [{ type: "text", text: "Hi" }] };

test("returns the text of a message the host never stored", () => {
  expect(unsentText([user("a", "Hello"), reply, user("b", "Lost text")], [{ id: "a" }, { id: "reply" }])).toBe("Lost text");
});

test("returns nothing when the host stored the last message or none was sent", () => {
  expect(unsentText([user("a", "Hello"), reply], [{ id: "a" }])).toBeUndefined();
  expect(unsentText([reply], [])).toBeUndefined();
});
