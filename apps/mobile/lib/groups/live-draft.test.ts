import { EventType } from "@ag-ui/client";
import type { LiveDraft } from "@ownbot/client-core";
import { expect, test } from "vitest";
import { readLiveDraft } from "./live-draft";

const sse = (events: object[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });

test("a member's streamed run becomes one draft per frame with its text and latest plan", async () => {
  const drafts: LiveDraft[] = [];
  const frames: Array<() => void> = [];
  await readLiveDraft(sse([
    { type: EventType.RUN_STARTED, threadId: "t", runId: "r" },
    { type: EventType.ACTIVITY_SNAPSHOT, messageId: "p", activityType: "PLAN", replace: true, content: { steps: [{ title: "Viết", status: "in_progress" }] } },
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "Đang " },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "viết" },
  ]), new AbortController().signal, (draft) => drafts.push(draft), (flush) => { frames.push(flush); return () => undefined; });
  expect(frames).toHaveLength(1);
  frames[0]!();
  expect(drafts).toEqual([{ text: "Đang viết", plan: { steps: [{ title: "Viết", status: "in_progress" }] },
    status: { motion: "working", label: "Working" }, visible: true, finished: false }]);
});

test("a stopped stream publishes nothing more", async () => {
  const abort = new AbortController();
  const drafts: LiveDraft[] = [];
  let flush: (() => void) | undefined;
  await readLiveDraft(sse([{ type: EventType.RUN_STARTED, threadId: "t", runId: "r" }]), abort.signal, (draft) => drafts.push(draft),
    (next) => { flush = next; return () => undefined; });
  abort.abort();
  flush?.();
  expect(drafts).toEqual([]);
});
