import { visualMarkerPositions } from "@ownbot/client-core";
import { expect, test } from "vitest";
import { isPlacedVisual } from "./placed-visual";

const surfaceId = "40000000-0000-4000-8000-000000000001";
const marker = `[[visual:${surfaceId}]]`;
const reply = (id: string, ...text: string[]) => ({
  id, role: "assistant", content: text.map((text) => ({ type: "text", text })),
});

test("a visual without a marker stays at its tool", () => {
  expect(isPlacedVisual([reply("first", "Here are the plans.")], { surfaceId })).toBe(false);
});

test("a marker hides the copy at the tool and places one visual in its answer", () => {
  const messages = [reply("first", "Tool ran."), reply("second", "Here are the plans.", marker)];
  expect(isPlacedVisual(messages, { surfaceId })).toBe(true);
  expect([...visualMarkerPositions(messages)]).toEqual([[surfaceId, { messageId: "second", index: 1 }]]);
});

test("two markers for the same visual use the first position across text parts and messages", () => {
  const messages = [reply("first", marker, marker), reply("second", marker)];
  expect([...visualMarkerPositions(messages)]).toEqual([[surfaceId, { messageId: "first", index: 0 }]]);
});

test("two different markers keep the two visuals in their respective positions", () => {
  const secondId = "40000000-0000-4000-8000-000000000002";
  const messages = [reply("answer", marker, `[[visual:${secondId}]]`)];
  expect([...visualMarkerPositions(messages)]).toEqual([
    [surfaceId, { messageId: "answer", index: 0 }], [secondId, { messageId: "answer", index: 1 }],
  ]);
});
