import { vi, expect, test } from "vitest";
import { fileTransferIdle, ARTIFACT_MAX_BYTES, ATTACHMENTS_MAX_COUNT, ArtifactSummarySchema, AttachmentSchema, AttachmentsSchema } from "./artifacts.ts";
import { QueueBotMessageSchema } from "./bot-messaging.ts";
import { SendToChannelInputSchema } from "./channels.ts";
import { AttachFilesArgsSchema } from "./sandbox.ts";

const artifactId = "d4a93dcc-fb84-421c-ac8e-c021d5331138";
const fields = { name: "Notes.md", mediaType: "text/markdown", sizeBytes: 34 };

test("attachment contracts allow only public metadata, safe names and supported media types", () => {
  const attachment = { artifactId, ...fields };
  expect(AttachmentSchema.parse(attachment)).toEqual(attachment);
  for (const extra of [{ storageKey: artifactId }, { name: "../x" }, { mediaType: "image/svg+xml" }, { sizeBytes: ARTIFACT_MAX_BYTES + 1 }]) {
    expect(AttachmentSchema.safeParse({ ...attachment, ...extra }).success).toBe(false);
  }
  expect(AttachmentsSchema.safeParse(Array(11).fill(attachment)).success).toBe(false);
  const summary = { ...fields, id: artifactId, familyId: artifactId, version: 1, sha256: "a".repeat(64), botId: null, channelId: null, source: null, createdAt: "2026-11-28T00:00:00.000Z" };
  expect(ArtifactSummarySchema.parse(summary)).toEqual(summary);
  expect(ArtifactSummarySchema.safeParse({ ...summary, storageKey: artifactId }).success).toBe(false);
});

test("send paths are optional, may be empty, and hold at most ten entries", () => {
  const message = { recipientAgentIds: [artifactId], text: "Review" };
  for (const paths of [undefined, [], ["report.md"], Array(10).fill("report.md")]) {
    expect(QueueBotMessageSchema.safeParse({ ...message, paths }).success).toBe(true);
    expect(SendToChannelInputSchema.safeParse({ ...message, channelId: artifactId, paths }).success).toBe(true);
  }
  for (const paths of [Array(11).fill("report.md")]) {
    expect(QueueBotMessageSchema.safeParse({ ...message, paths }).success).toBe(false);
    expect(SendToChannelInputSchema.safeParse({ ...message, channelId: artifactId, paths }).success).toBe(false);
  }
});

test("reply attachments accept only distinct workspace files within the count limit", () => {
  expect(AttachFilesArgsSchema.parse({ paths: ["/workspace/reports/./image.png", "./notes.txt"] })).toEqual({
    paths: ["reports/image.png", "notes.txt"],
  });
  const files = Array.from({ length: ATTACHMENTS_MAX_COUNT }, (_, index) => `${index}.txt`);
  expect(AttachFilesArgsSchema.safeParse({ paths: files }).success).toBe(true);
  for (const paths of [[], [...files, "extra.txt"], ["x.txt", "/workspace/./x.txt"]]) {
    expect(AttachFilesArgsSchema.safeParse({ paths }).success).toBe(false);
  }
  for (const path of ["/etc/passwd", "/workspace-other/file.txt", "/workspace/../file.txt", "sub/../../file.txt",
    "./C:/file.txt", "sub\\file.txt", "/workspace//file.txt", "/workspace/.", "folder/", "a\0b.txt", "x".repeat(1025)]) {
    expect(AttachFilesArgsSchema.safeParse({ paths: [path] }).success, path).toBe(false);
  }
});

test("file transfer timeout follows the last progress event", async () => {
  vi.useFakeTimers();
  const transfer = fileTransferIdle(new AbortController().signal, 100);
  try {
    await vi.advanceTimersByTimeAsync(75);
    transfer.progress();
    await vi.advanceTimersByTimeAsync(99);
    expect(transfer.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(transfer.signal.reason).toMatchObject({ name: "TimeoutError" });
  } finally {
    transfer.close();
    vi.useRealTimers();
  }
});
