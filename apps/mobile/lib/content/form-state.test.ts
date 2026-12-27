import {
  readA2uiChecklist, readA2uiLocalFormEdits, resolveA2uiComposition, resolveA2uiLocalComposition,
  type A2uiComposition,
} from "@ownbot/contracts";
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

test("retains unsent form edits for stable IDs even when bot values change", () => {
  const form = createSurfaceForm();
  form.reconcile(fixture(1, "", "", true).version);
  form.edit("/first", "My first value");
  form.edit("/second", "My second value");
  expect(form.reconcile(fixture(1).version)).toEqual(new Map([["/first", "My first value"], ["/second", "My second value"]]));
  expect(form.reconcile(fixture(2, "", "Updated by bot").version)).toEqual(new Map([["/first", "My first value"], ["/second", "My second value"]]));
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

test("uses shown local form values only when the person submits a bound event", async () => {
  const form = createSurfaceForm();
  const { input, version } = fixture(1, "Initial", "Other");
  form.reconcile(version);
  const edits = form.edit("/second", "Private draft");
  expect(form.invokeLocal(input, version, "local", { call: "setValue", args: { path: "/first", value: "Local edit" } })).toBe(true);
  const rerendered = { ...version };
  form.reconcile(rerendered);
  const rendered = resolveA2uiLocalComposition(input, form.localData(input, 1)!)!;
  const values = readA2uiLocalFormEdits(version.root, rendered, edits);
  const send = vi.fn(async () => {});

  expect(values.get("/first")).toBe("Local edit");
  await form.submit(input, rerendered, "save", "save", () => idempotencyKey, send, () => {}, values);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    componentId: "save", actionId: "save", revision: 1, idempotencyKey, values: { first: "Local edit" },
  });
  expect(form.reconcile(fixture(2, "Bot update", "Other").version)).toEqual(new Map([["/second", "Private draft"]]));
  expect(form.localData(input, 2)).toBeUndefined();
});

test("keeps local filter edits while their action ID stays stable", () => {
  const { input } = fixture(1);
  input.components.push({ id: "local", component: "Button", child: "local-label",
    action: { functionCall: { call: "setValue", args: { path: "/second", value: "Local filter" } } } },
    { id: "local-label", component: "Text", text: "Set filter" });
  input.components[0] = { id: "root", component: "Column", children: ["first", "second", "save", "local"] };
  const form = createSurfaceForm();
  const version = { revision: 1, root: resolveA2uiComposition(input)!, preview: false };
  form.reconcile(version, input);
  expect(form.invokeLocal(input, version, "local", { call: "setValue", args: { path: "/second", value: "Local filter" } })).toBe(true);
  const revised = { ...input, data: { ...input.data, second: "Bot default" } };
  form.reconcile({ ...version, revision: 2, root: resolveA2uiComposition(revised)! }, revised);
  expect(form.localData(revised, 2)?.second).toBe("Local filter");
  const replaced = fixture(3, "", "New value");
  form.reconcile(replaced.version, replaced.input);
  expect(form.localData(replaced.input, 3)).toBeUndefined();
});

test("restores checklist edits by component ID and leaves submit-bound checkboxes to the form", () => {
  const input: A2uiComposition = {
    summary: "Review the plans.", data: { review: false, confirm: false }, components: [
      { id: "root", component: "Column", children: ["review", "confirm", "submit"] },
      { id: "review", component: "CheckBox", label: "Review the plans", value: { path: "/review" } },
      { id: "confirm", component: "CheckBox", label: "Confirm selection", value: { path: "/confirm" } },
      { id: "submit", component: "Button", child: "label", action: { event: { name: "confirm", context: { confirm: { path: "/confirm" } } } } },
      { id: "label", component: "Text", text: "Submit" },
    ],
  };
  const version = { root: resolveA2uiComposition(input)!, revision: 1, preview: false };
  const read = vi.fn(() => true);
  const checks = readA2uiChecklist(input, version.root, read);
  expect(read).toHaveBeenCalledExactlyOnceWith("review", "/review");
  const form = createSurfaceForm();
  expect(form.reconcile(version, input, checks)).toEqual(new Map([["/review", true]]));
});
