import { EventType, type BaseEvent } from "@ag-ui/client";
import type { ThreadMessage } from "@assistant-ui/react-native";
import { rowToThreadMessage } from "@ownbot/client-core";
import {
  A2UI_ACTIVITY, A2UI_CATALOG, A2UI_DISPLAY_ACTIVITY, A2UI_PART_NAME, A2UI_PREVIEW_ACTIVITY, MESSAGE_ATTACHMENTS_EVENT,
  richUiSurfaceHeader, type A2uiSurface,
} from "@ownbot/contracts";
import { expect, test } from "vitest";
import { projectTranscript } from "../chat/transcript-parts";
import { ATTACHMENTS_PART_NAME, createContentEventNormalizer } from "./surface-events";

const surfaceId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const base = { surfaceId, revision: 1, catalogId: A2UI_CATALOG, catalogRevision: 1, schemaVersion: "0.9.1",
  botName: "Planner", summary: "Review the plans.", a2ui_operations: [
    { version: "v0.9", createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
    { version: "v0.9", updateComponents: { surfaceId, components: [{ id: "root", component: "OwnBotComparison", data: { path: "/data" } }] } },
    { version: "v0.9", updateDataModel: { surfaceId, path: "/", value: {
      data: { title: "Plans", columns: ["Cost"], items: [{ label: "Annual", values: ["$12"] }] },
    } } },
  ],
};
const committed: A2uiSurface = { ...base, anchorMessageId: "anchor", toolCallId: "show-plans" };
const event = (value: object) => value as BaseEvent;
const row = (id: string, name: string, data: unknown): ThreadMessage => {
  const message = rowToThreadMessage({ id, role: "assistant", content: "", createdAt: new Date(0) });
  if (message.role !== "assistant") throw new Error("Expected assistant message");
  return { ...message, content: [{ type: "data", name, data }] };
};

test("projects the streamed, final, and stored visual to one stable surface id", () => {
  const normalize = createContentEventNormalizer();
  normalize(event({ type: EventType.RUN_STARTED, runId }));
  const preview = { status: "building", surfaceId, runId, tool: "ui_show", progressTokens: 5, surface: base };
  const snapshot = (activityType: string, data: unknown) => normalize(event({
    type: EventType.ACTIVITY_SNAPSHOT, activityType, replace: true, messageId: surfaceId, content: data,
  }));
  expect(snapshot(A2UI_PREVIEW_ACTIVITY, preview)).toMatchObject({ activityType: A2UI_DISPLAY_ACTIVITY });
  expect(snapshot(A2UI_PREVIEW_ACTIVITY, { ...preview, runId: surfaceId })).toBeUndefined();
  expect(snapshot(A2UI_ACTIVITY, committed)).toMatchObject({ activityType: A2UI_DISPLAY_ACTIVITY });

  const anchor = row("anchor", A2UI_PART_NAME, preview);
  expect(projectTranscript([anchor])[0]?.surfaces.map(({ id }) => id)).toEqual([surfaceId]);
  const handoff = projectTranscript([anchor, row("other", A2UI_PART_NAME, committed)]);
  expect(handoff.map(({ surfaces }) => surfaces.map(({ id, revision }) => ({ id, revision })))).toEqual([[{ id: surfaceId, revision: 1 }], []]);
  const loaded = projectTranscript([row("anchor", A2UI_PART_NAME, richUiSurfaceHeader(committed))]);
  expect(loaded[0]?.surfaces.map(({ id }) => id)).toEqual([surfaceId]);
});

test("moves validated live attachments onto the message that owns them", () => {
  const normalize = createContentEventNormalizer();
  const file = { artifactId: surfaceId, name: "notes.txt", mediaType: "text/plain", sizeBytes: 42 };
  const attachmentFrame = normalize(event({ type: EventType.CUSTOM, name: MESSAGE_ATTACHMENTS_EVENT, messageId: "anchor", value: [file] }));
  expect(attachmentFrame).toMatchObject({ type: EventType.ACTIVITY_SNAPSHOT, content: { messageId: "anchor", attachments: [file] } });
  const incoming = row("activity", ATTACHMENTS_PART_NAME, { messageId: "anchor", attachments: [file] });
  const anchor = rowToThreadMessage({ id: "anchor", role: "assistant", content: "Notes ready.", createdAt: new Date(0) });
  const rows = projectTranscript([anchor, incoming]);
  expect(rows[0]?.attachments).toEqual([file]);
  expect(rows[1]?.attachments).toEqual([]);
});
