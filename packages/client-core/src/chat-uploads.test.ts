import { DEFAULT_MEMBER_FILE_MAX_BYTES } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { chatUploadHeaders, chatUploadSendStatus, checkChatUpload, omitChatAttachmentMetadata } from "./chat-uploads.ts";

test("uses the supported extension and safely encodes the original name", () => {
  const file = checkChatUpload("Résumé.CSV", 3, DEFAULT_MEMBER_FILE_MAX_BYTES);
  expect(file).toEqual({ file: { name: "Résumé.CSV", sizeBytes: 3, mediaType: "text/csv" } });
  if (!file.file) throw new Error("The CSV fixture should be valid.");
  expect(chatUploadHeaders(file.file)).toEqual({ "x-ownbot-file-name": "R%C3%A9sum%C3%A9.CSV", "content-type": "text/csv" });
});

test("checks the host limit and safe names", () => {
  expect(checkChatUpload("photo.png", DEFAULT_MEMBER_FILE_MAX_BYTES + 1, DEFAULT_MEMBER_FILE_MAX_BYTES).error).toContain("too large");
  expect(checkChatUpload("photo.png", 1024 ** 2 + 1, 1024 ** 2).error).toContain("1 MB");
  expect(checkChatUpload("../photo.png", 1, DEFAULT_MEMBER_FILE_MAX_BYTES).error).toContain("invalid name");
});

test("accepts files with unknown extensions or no extension as binary", () => {
  for (const name of ["photo.HEIC", "document.odt", "Makefile"]) {
    expect(checkChatUpload(name, 12, DEFAULT_MEMBER_FILE_MAX_BYTES)).toEqual({
      file: { name, sizeBytes: 12, mediaType: "application/octet-stream" },
    });
  }
});

test("a failed or pending upload blocks sending", () => {
  expect(chatUploadSendStatus(["ready"])).toBeUndefined();
  expect(chatUploadSendStatus(["ready", "pending"])).toMatch(/finish uploading/);
  expect(chatUploadSendStatus(["pending", "failed"])).toMatch(/Retry or remove/);
});

test("file metadata used by the transcript stays off the run request", () => {
  const message = { id: "user", role: "user", content: "", metadata: { voice: true, attachments: [{ name: "draft.txt" }] } };
  expect(omitChatAttachmentMetadata(message)).toEqual({ id: "user", role: "user", content: "", metadata: { voice: true } });
  expect(message.metadata.attachments).toEqual([{ name: "draft.txt" }]);
});
