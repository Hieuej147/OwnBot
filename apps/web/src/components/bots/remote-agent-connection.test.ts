import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, field, mount, settled, submit, type, type Mounted } from "./connectors/test-dom";
import BotEditor from "./bot-editor";
import type { BotRecord } from "../../api/bots";

const remote = vi.hoisted(() => ({
  createSecret: vi.fn(), rotateSecret: vi.fn(), deleteSecret: vi.fn(), testRemoteAgent: vi.fn(),
}));
vi.mock("../../lib/bots/remote-agent", () => remote);
vi.mock("../../lib/providers/queries", () => ({
  useProviderModels: () => ({ isPending: false, isError: true }), useProviderSettings: () => ({}), useMemberBotProviders: () => ({}),
}));
vi.mock("../../lib/skills", () => ({ useSkills: () => ({}) }));

const SECRET = "00000000-0000-4000-8000-000000000001";
const NEW_SECRET = "00000000-0000-4000-8000-000000000002";
let mounted: Mounted | undefined;
beforeEach(() => {
  for (const mock of Object.values(remote)) mock.mockReset();
  remote.createSecret.mockResolvedValue({ id: NEW_SECRET });
  remote.rotateSecret.mockResolvedValue({ id: SECRET });
  remote.deleteSecret.mockResolvedValue(undefined);
});
afterEach(() => { mounted?.unmount(); mounted = undefined; });

const bot = (runtime: BotRecord["runtime"]): BotRecord => ({
  id: "bot", name: "Ledger", title: "Finance", description: "", instructions: "", color: "#000000", avatar: null,
  modelId: null, runtime, pinned: false, accessLevel: "manage",
} as BotRecord);
const text = (container: HTMLElement) => container.textContent ?? "";

test("a typed key becomes a secret and the runtime names it; the value never goes in the bot", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: bot({ kind: "agui_remote", endpointUrl: "https://agent.example/" }), section: "runtime", onSave: save }));
  await type(field(mounted.container, "Key header"), "X-Api-Key");
  await type(field(mounted.container, "Key"), "Bearer typed_key_0123456789");
  await submit(mounted.container);
  expect(remote.createSecret).toHaveBeenCalledWith({ name: expect.stringMatching(/^Remote agent Ledger /), value: "Bearer typed_key_0123456789" });
  expect(save).toHaveBeenCalledWith({ runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: NEW_SECRET, secretHeader: "X-Api-Key" } });
  expect(JSON.stringify(save.mock.calls)).not.toContain("typed_key");
  expect(field<HTMLInputElement>(mounted.container, "Key").value).toBe("");
});

test("a new key for a saved one rotates it in place; removing it drops it from the runtime and deletes it", async () => {
  const save = vi.fn(async () => {});
  const keyed = bot({ kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: SECRET, secretHeader: "Authorization" });
  mounted = await mount(createElement(BotEditor, { bot: keyed, section: "runtime", onSave: save }));
  await type(field(mounted.container, "Key"), "Bearer rotated_key_0123456789");
  await submit(mounted.container);
  expect(remote.rotateSecret).toHaveBeenCalledWith(SECRET, { value: "Bearer rotated_key_0123456789" });
  expect(save).not.toHaveBeenCalled();
  mounted.unmount();

  mounted = await mount(createElement(BotEditor, { bot: keyed, section: "runtime", onSave: save }));
  await click(button(mounted.container, "Remove saved key"));
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/" } });
  expect(remote.deleteSecret).toHaveBeenCalledWith(SECRET);
});

test("moving to another origin does not carry the saved key along", async () => {
  const save = vi.fn(async () => {});
  const keyed = bot({ kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: SECRET, secretHeader: "Authorization" });
  mounted = await mount(createElement(BotEditor, { bot: keyed, section: "runtime", onSave: save }));
  await type(field(mounted.container, "Agent endpoint URL"), "https://other.example/");
  expect(text(mounted.container)).not.toContain("Remove saved key");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ runtime: { kind: "agui_remote", endpointUrl: "https://other.example/" } });
});

test("Test shows the event names on success and fixed words on failure", async () => {
  const keyed = bot({ kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: SECRET, secretHeader: "Authorization" });
  mounted = await mount(createElement(BotEditor, { bot: keyed, section: "runtime", onSave: vi.fn() }));
  remote.testRemoteAgent.mockResolvedValueOnce({ ok: true, events: ["RUN_STARTED", "TEXT_MESSAGE_START"] });
  await click(button(mounted.container, "Test"));
  await settled(() => {});
  expect(remote.testRemoteAgent).toHaveBeenLastCalledWith({ endpointUrl: "https://agent.example/", botId: "bot" });
  expect(text(mounted.container)).toContain("It answered: RUN_STARTED, TEXT_MESSAGE_START");

  remote.testRemoteAgent.mockResolvedValueOnce({ ok: false, reason: "unauthorized", status: 401 });
  await type(field(mounted.container, "Key"), "Bearer typed_key_0123456789");
  await click(button(mounted.container, "Test"));
  await settled(() => {});
  expect(remote.testRemoteAgent).toHaveBeenLastCalledWith({
    endpointUrl: "https://agent.example/", credential: { header: "Authorization", value: "Bearer typed_key_0123456789" },
  });
  expect(text(mounted.container)).toContain("The agent refused the request.");
});

test("a remote connection fills empty create fields and preserves the person's edits", async () => {
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: vi.fn() }));
  await click(mounted.container.querySelector<HTMLInputElement>('input[value="agui_remote"]')!);
  expect(text(mounted.container)).not.toContain("Instructions (system prompt)");
  const name = field<HTMLInputElement>(mounted.container, "Name");
  const description = field<HTMLTextAreaElement>(mounted.container, "What should this bot help with?");
  await type(field(mounted.container, "Agent endpoint URL"), "https://agent.example/");
  let finish!: (result: { ok: boolean; events: string[]; identity: { name: string; description: string } }) => void;
  remote.testRemoteAgent.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click(button(mounted.container, "Test"));
  await type(name, "My ledger");
  await settled(() => finish({ ok: true, events: ["RUN_STARTED"], identity: { name: "Agent", description: "Tracks expenses." } }));
  expect(name.value).toBe("My ledger");
  expect(description.value).toBe("Tracks expenses.");
  await settled(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(description, "Team expenses only.");
    description.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  expect(description.value).toBe("Team expenses only.");
});
