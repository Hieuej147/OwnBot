import { EventType, type BaseEvent } from "@ag-ui/core";
import { describe, expect, test } from "vitest";
import { createRoutineReplyFilter } from "./routine-reply.ts";

const start = { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as BaseEvent;
const chunk = (delta: string) => ({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta }) as BaseEvent;
const end = { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as BaseEvent;
const finished = { type: EventType.RUN_FINISHED } as BaseEvent;

function play(frames: BaseEvent[]): BaseEvent[] {
  const filter = createRoutineReplyFilter();
  return frames.flatMap((frame) => filter(frame));
}

describe("routine silent reply", () => {
  test("a reply that is only NO_RESPONSE, split across chunks and repeated, posts no message", () => {
    const out = play([start, chunk("NO_RES"), chunk("PONSE "), chunk("NO_RESPONSE"), end, finished]);
    expect(out.map((frame) => frame.type)).toEqual([EventType.RUN_FINISHED]);
  });

  test("a reply that only starts like the sentinel streams in full", () => {
    const out = play([start, chunk("NO"), chunk(" news today."), end, finished]);
    expect(out.map((frame) => frame.type)).toEqual([EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT, EventType.TEXT_MESSAGE_END, EventType.RUN_FINISHED]);
    expect((out[1] as BaseEvent & { delta: string }).delta).toBe("NO news today.");
  });

  test("ordinary text is not held back", () => {
    const filter = createRoutineReplyFilter();
    expect(filter(start)).toEqual([]);
    expect(filter(chunk("Sales rose")).map((frame) => frame.type)).toEqual([EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT]);
  });
});
