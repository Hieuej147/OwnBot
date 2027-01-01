import { expect, test } from "vitest";
import { sendAdmitted, sendText } from "./pending-send";

const runId = "00000000-0000-4000-8000-000000000003";
const at = "2026-10-01T00:00:00.000Z";

test("a send is resent only when it is text", () => {
  expect(sendText([{ role: "user", content: "earlier" }, { role: "assistant", content: "ok" }, { role: "user", content: "Xin chào 🌱" }])).toBe("Xin chào 🌱");
  expect(sendText([{ role: "user", content: [{ type: "text", text: "Xin " }, { type: "text", text: "chào" }] }])).toBe("Xin chào");
  expect(sendText([{ role: "user", content: [{ type: "text", text: "see" }, { type: "binary", mimeType: "image/png", data: "x" }] }])).toBeUndefined();
  expect(sendText([{ role: "user", content: "  " }])).toBeUndefined();
  expect(sendText([{ role: "assistant", content: "only a reply" }])).toBeUndefined();
});

test("the host took the send when its run is running or left messages", () => {
  const user = { id: "m1", parentId: null, role: "user" as const, content: "hi", reactions: [], createdAt: at };
  expect(sendAdmitted({ messages: [user], activeRun: null }, runId)).toBe(false);
  expect(sendAdmitted({ messages: [user], activeRun: { runId, startSeq: 4 } }, runId)).toBe(true);
  expect(sendAdmitted({ messages: [{ ...user, runId }], activeRun: null }, runId)).toBe(true);
});
