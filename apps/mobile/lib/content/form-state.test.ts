import { resolveA2uiComposition, type A2uiComposition } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { createSurfaceForm } from "./form-state";

const idempotencyKey = "10000000-0000-4000-8000-000000000002";
const fixture = (revision: number, first = "", second = "", preview = false) => {
  const input: A2uiComposition = {
    summary: "Edit the details.", data: { first, second }, components: [
      { id: "root", component: "Column", children: ["first", "second", "save"] },
      { id: "first", component: "TextField", label: "First", value: { path: "/first" } },
      { id: "second", component: "TextField", label: "Second", value: { path: "/second" } },
      { id: "save", component: "Button", child: "label", action: { event: { name: "save", context: { first: { path: "/first" } } } } },
      { id: "label", component: "Text", text: "Save" },
    ],
  };
  return { input, version: { revision, root: resolveA2uiComposition(input)!, preview } };
};

test("retains form edits through preview and storage, and uses changed bot values", () => {
  const form = createSurfaceForm();
  form.reconcile(fixture(1, "", "", true).version);
  form.edit("/first", "My first value");
  form.edit("/second", "My second value");
  expect(form.reconcile(fixture(1).version)).toEqual(new Map([["/first", "My first value"], ["/second", "My second value"]]));
  expect(form.reconcile(fixture(2, "", "Updated by bot").version)).toEqual(new Map([["/first", "My first value"]]));
});

test("blocks concurrent and completed duplicates and submits only bound values", async () => {
  const form = createSurfaceForm();
  const { input, version } = fixture(1);
  form.reconcile(version);
  form.edit("/first", "One");
  form.edit("/second", "Two");
  let finish!: () => void;
  const send = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const update = vi.fn();
  const invoke = () => form.submit(input, version, "save", "save", () => idempotencyKey, send, update);
  const first = invoke();
  await invoke();
  expect(send).toHaveBeenCalledExactlyOnceWith({ componentId: "save", actionId: "save", revision: 1, idempotencyKey, values: { first: "One" } });
  finish();
  await first;
  await invoke();
  expect(send).toHaveBeenCalledOnce();
  expect(form.reconcile(fixture(2).version)).toEqual(new Map([["/second", "Two"]]));
});

test("uses the same key after a failed submit with the same values", async () => {
  const form = createSurfaceForm();
  const { input, version } = fixture(1);
  form.reconcile(version);
  const key = vi.fn(() => idempotencyKey);
  const send = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Connection closed."));
  const invoke = () => form.submit(input, version, "save", "save", key, send, () => {});
  await expect(invoke()).rejects.toThrow("Connection closed.");
  await invoke();
  expect(key).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
});

test("keeps previews editable without sending actions", async () => {
  const form = createSurfaceForm();
  const { input, version } = fixture(1, "", "", true);
  form.reconcile(version);
  form.edit("/first", "Draft");
  const send = vi.fn();
  await form.submit(input, version, "save", "save", () => idempotencyKey, send, () => {});
  expect(send).not.toHaveBeenCalled();
});
