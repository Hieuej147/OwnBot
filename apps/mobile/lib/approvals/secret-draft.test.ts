import { expect, test, vi } from "vitest";
import { createSecretDraft } from "./secret-draft";

test("clears the masked field before returning a key and makes the draft single use", () => {
  const draft = createSecretDraft();
  const sample = "sample";
  draft.write(sample);
  const clearInput = vi.fn(() => {
    expect(draft.take(false, () => {})).toBeUndefined();
  });
  const body = draft.take(false, clearInput);
  expect(body?.valueOf()).toEqual({ value: sample });
  expect(clearInput).toHaveBeenCalledOnce();
  expect(draft.take(false, () => {})).toBeUndefined();
});

test("clears invalid, skipped, and backgrounded drafts", () => {
  const draft = createSecretDraft();
  const clearInput = vi.fn();
  draft.write(" invalid ");
  expect(draft.take(false, clearInput)).toBeUndefined();
  draft.write("sample");
  expect(draft.take(true, clearInput)).toEqual({ skipped: true });
  expect(draft.take(false, clearInput)).toBeUndefined();
  draft.write("sample");
  draft.clear();
  expect(draft.take(false, clearInput)).toBeUndefined();
  expect(clearInput).toHaveBeenCalledTimes(4);
});
