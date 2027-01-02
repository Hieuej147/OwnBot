import { expect, test } from "vitest";
import { HostResponseError } from "../api/json";
import { createMobileAttachmentDrafts, uploadFailure, type DraftFile } from "./chat-upload-store";

function file(id: string): DraftFile {
  return { id, uri: "file:///cache/sample.txt", name: "sample.txt", sizeBytes: 6, mediaType: "text/plain", state: "ready", artifactId: `artifact-${id}` };
}

test("keeps draft files in their chat across a refused or interrupted send", () => {
  const store = createMobileAttachmentDrafts();
  const first = file("first");
  const second = file("second");
  store.write("one", { files: [first] });
  store.write("two", { files: [second] });
  store.sending("one", "message", [first.artifactId!]);
  store.reconcile("one", [{ id: "another-message" }]);
  expect(store.read("one").files).toEqual([first]);
  store.admitted("one", "another-message");
  expect(store.read("one").files).toEqual([first]);
  store.reconcile("one", [{ id: "message" }]);
  expect(store.read("one").files).toEqual([]);
  expect(store.read("two").files).toEqual([second]);
});

test("a late progress update cannot bring back a removed file", () => {
  const store = createMobileAttachmentDrafts();
  store.write("chat", { files: [file("old")] });
  store.write("chat", { files: [] });
  store.update("chat", "old", { percent: 100, state: "ready" });
  expect(store.read("chat").files).toEqual([]);
});

test("an upload stopped by leaving the app waits to start again, while a refused upload fails", () => {
  const paused = uploadFailure(new DOMException("The operation was aborted.", "AbortError"), true, 1024);
  expect(paused).toEqual({ state: "waiting", percent: undefined, error: undefined });
  const store = createMobileAttachmentDrafts();
  store.write("chat", { files: [{ ...file("sent"), state: "pending", artifactId: undefined, percent: 40 }] });
  store.update("chat", "sent", paused);
  expect(store.read("chat").files[0]).toMatchObject({ state: "waiting", percent: undefined, error: undefined });
  expect(uploadFailure(new HostResponseError(413, "file_too_large"), false, 1024)).toMatchObject({ state: "failed", error: expect.any(String) });
});
