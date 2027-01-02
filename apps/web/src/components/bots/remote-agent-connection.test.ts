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
  useProviderModels: () => ({ isPending: false, isError: true }), useProviderSettings: () => ({}), useWorkspaceProviders: () => ({}),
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


const labels = (container: HTMLElement) => [...container.querySelectorAll("label, summary")].map((node) => node.textContent?.trim());
async function newExternalAgent(save = vi.fn(async () => {})) {
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save }));
  await click(mounted.container.querySelector<HTMLInputElement>('input[value="agui_remote"]')!);
  return { container: mounted.container, save };
}

test("a new external agent asks only for its address, key and skills", async () => {
  const { container } = await newExternalAgent();
  expect(labels(container)).toEqual(expect.arrayContaining(["Agent endpoint URL", "Key header", "Key", "Skills"]));
  for (const hidden of ["Name", "Title", "What should this bot help with?", "Instructions (system prompt)", "Model", "Thinking level", "Effort", "Advanced", "Show reasoning"]) {
    expect(labels(container), hidden).not.toContain(hidden);
  }
  // The runtime choice stays in reach to go back to a provider CLI.
  expect(container.querySelector<HTMLInputElement>('input[value="cli"]')).not.toBeNull();
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  expect(button(container, "Create bot").disabled).toBe(true);
  expect(text(container)).toContain("Test the connection to read the agent's name.");
});

test("a passing test previews the agent's identity and creates the bot with it", async () => {
  const { container, save } = await newExternalAgent();
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  remote.testRemoteAgent.mockResolvedValueOnce({ ok: true, events: ["RUN_STARTED"], identity: { name: "Ledger Agent", description: "Tracks expenses.", version: "1.0" } });
  await click(button(container, "Test"));
  await settled(() => {});
  const preview = container.querySelector('[aria-label="Agent identity"]')!;
  expect(preview.textContent).toContain("Ledger Agent");
  expect(preview.textContent).toContain("Tracks expenses.");
  expect(button(container, "Create bot").disabled).toBe(false);
  await submit(container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    name: "Ledger Agent", description: "Tracks expenses.", instructions: "", modelId: null, thinkingLevel: null,
    runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/" },
  }));
});

test("a failed create deletes the key it stored, so a retry stores one key and keeps the form", async () => {
  const save = vi.fn(async () => {}).mockRejectedValueOnce(new Error("The host is busy."));
  const { container } = await newExternalAgent(save);
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  await type(field(container, "Key"), "Bearer typed_key_0123456789");
  remote.testRemoteAgent.mockResolvedValueOnce({ ok: true, events: ["RUN_STARTED"], identity: { name: "Ledger Agent" } });
  await click(button(container, "Test"));
  await settled(() => {});
  await submit(container);
  await settled(() => {});
  expect(text(container)).toContain("The host is busy.");
  expect(remote.deleteSecret).toHaveBeenCalledWith(NEW_SECRET);
  expect(field<HTMLInputElement>(container, "Key").value).toBe("Bearer typed_key_0123456789");
  expect(button(container, "Create bot").disabled).toBe(false);
  await submit(container);
  await settled(() => {});
  expect(remote.createSecret).toHaveBeenCalledTimes(2);
  expect(remote.deleteSecret).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: NEW_SECRET, secretHeader: "Authorization" },
  }));
});

test("an agent without a name gets one from its host and can be renamed later", async () => {
  const { container, save } = await newExternalAgent();
  await type(field(container, "Agent endpoint URL"), "https://agent.example/v1/");
  remote.testRemoteAgent.mockResolvedValueOnce({ ok: true, events: ["RUN_STARTED"] });
  await click(button(container, "Test"));
  await settled(() => {});
  const preview = container.querySelector('[aria-label="Agent identity"]')!;
  expect(preview.textContent).toContain("Agent at agent.example");
  expect(preview.textContent).toContain("The agent did not report a name. You can rename it later in the bot settings.");
  await submit(container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Agent at agent.example", description: "" }));
});

test("changing the address or key after a test needs a new test before creating", async () => {
  const { container, save } = await newExternalAgent();
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  await type(field(container, "Key"), "Bearer typed_key_0123456789");
  remote.testRemoteAgent.mockResolvedValue({ ok: true, events: ["RUN_STARTED"], identity: { name: "Ledger Agent" } });
  await click(button(container, "Test"));
  await settled(() => {});
  expect(remote.testRemoteAgent).toHaveBeenLastCalledWith({
    endpointUrl: "https://agent.example/", credential: { header: "Authorization", value: "Bearer typed_key_0123456789" },
  });
  await type(field(container, "Key"), "Bearer other_key_0123456789");
  expect(button(container, "Create bot").disabled).toBe(true);
  expect(container.querySelector('[aria-label="Agent identity"]')).toBeNull();
  await submit(container);
  expect(save).not.toHaveBeenCalled();
  await click(button(container, "Test"));
  await settled(() => {});
  await type(field(container, "Agent endpoint URL"), "https://other.example/");
  expect(button(container, "Create bot").disabled).toBe(true);
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  expect(button(container, "Create bot").disabled).toBe(false);
  await submit(container);
  expect(remote.createSecret).toHaveBeenCalledWith({ name: expect.stringMatching(/^Remote agent Ledger Agent /), value: "Bearer other_key_0123456789" });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Ledger Agent",
    runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/", secretId: NEW_SECRET, secretHeader: "Authorization" } }));
});

test("a failed test shows no identity and keeps Create off", async () => {
  const { container } = await newExternalAgent();
  await type(field(container, "Agent endpoint URL"), "https://agent.example/");
  remote.testRemoteAgent.mockResolvedValueOnce({ ok: false, reason: "not_agui" });
  await click(button(container, "Test"));
  await settled(() => {});
  expect(container.querySelector('[aria-label="Agent identity"]')).toBeNull();
  expect(button(container, "Create bot").disabled).toBe(true);
});
