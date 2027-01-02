import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ProviderModels, WorkspaceProvider } from "@ownbot/contracts";
import { alerts, button, click, field, mount, settled, submit, type, type Mounted } from "./connectors/test-dom";
import BotEditor from "./bot-editor";
import type { BotRecord } from "../../api/bots";

const { useProviderModels, useProviderSettings, useWorkspaceProviders } = vi.hoisted(() => ({
  useProviderModels: vi.fn<(id: string | null) => { data?: ProviderModels; isPending: boolean; isError: boolean }>(),
  useProviderSettings: vi.fn<(enabled?: boolean) => { data?: { providers: Array<{ id: string; status: string }> } }>(),
  useWorkspaceProviders: vi.fn<(enabled: boolean) => { data?: WorkspaceProvider[] }>(),
}));
vi.mock("../../lib/providers/queries", () => ({ useProviderModels, useProviderSettings, useWorkspaceProviders }));
vi.mock("../../lib/skills", () => ({ useSkills: () => ({}) }));
beforeEach(() => {
  useProviderModels.mockReset().mockReturnValue({ isPending: false, isError: true });
  useProviderSettings.mockReset().mockReturnValue({});
  useWorkspaceProviders.mockReset().mockReturnValue({});
});

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; });
const bot: BotRecord = { id: "bot", name: "Assistant", description: "", instructions: "", color: "#000000", avatar: null, modelId: null, runtime: { kind: "cli", provider: null }, pinned: false, thinkingLevel: "high", reasoningDisplay: "off" };

test("new bots default to provider thinking and visible reasoning, and save both settings", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save }));
  expect(field<HTMLSelectElement>(mounted.container, "Thinking level").value).toBe("");
  expect(field<HTMLInputElement>(mounted.container, "Show reasoning").checked).toBe(true);
  await type(field(mounted.container, "Name"), "Reasoner");
  await type(field<HTMLSelectElement>(mounted.container, "Provider"), "codex");
  await type(field<HTMLSelectElement>(mounted.container, "Effort"), "high");
  await click(field(mounted.container, "Show reasoning"));
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: "high", reasoningDisplay: "off" }));
});

test("existing settings can be cleared to provider default and reasoning turned on", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot, onSave: save }));
  expect(button(mounted.container, "Save").disabled).toBe(true);
  await type(field<HTMLSelectElement>(mounted.container, "Thinking level"), "");
  await click(field(mounted.container, "Show reasoning"));
  expect(button(mounted.container, "Save").disabled).toBe(false);
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: null, reasoningDisplay: "on" }));
});

test("a remote agent's form has no reasoning toggle and its thinking level stays agent-controlled", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: { ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/" } }, onSave: save }));
  expect(field<HTMLSelectElement>(mounted.container, "Thinking level").disabled).toBe(true);
  // The agent decides what reasoning it shows; the toggle is only for provider CLIs.
  expect(mounted.container.querySelector('input[type="checkbox"][id$="-reasoning"]')).toBeNull();
  await type(field(mounted.container, "Name"), "Ledger");
  await submit(mounted.container);
  // The remote agent keeps its own level: the stored "high" is cleared, never sent.
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Ledger", thinkingLevel: null }));
});

test("an edit saves only the changed fields, and a second save only what changed after the first", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: { ...bot, modelId: "model-a" }, section: "runtime", onSave: save }));
  await type(field(mounted.container, "Model"), "");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith({ modelId: null });
  expect(button(mounted.container, "Save changes").disabled).toBe(true);
  await type(field<HTMLSelectElement>(mounted.container, "Thinking level"), "low");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith({ thinkingLevel: "low" });
});

test("switching to a remote agent sends the runtime and clears the stored thinking level", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot, section: "runtime", onSave: save }));
  await click(field(mounted.container, "External AG-UI agent"));
  await type(field(mounted.container, "Agent endpoint URL"), " https://agent.example/ ");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ runtime: { kind: "agui_remote", endpointUrl: "https://agent.example/" }, thinkingLevel: null });
});

test("another tab's save arriving in the bot prop neither enables Save nor gets sent back", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot, section: "instructions", onSave: save }));
  await mounted.rerender(createElement(BotEditor, { bot: { ...bot, name: "Renamed", modelId: "model-b" }, section: "instructions", onSave: save }));
  expect(button(mounted.container, "Save changes").disabled).toBe(true);
  const instructions = field<HTMLTextAreaElement>(mounted.container, "Instructions (system prompt)");
  await settled(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(instructions, "Be brief.");
    instructions.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ instructions: "Be brief." });
});

test("a failed save keeps the draft and the next save still sends it", async () => {
  const save = vi.fn(async () => { throw new Error("Bot is archived"); });
  mounted = await mount(createElement(BotEditor, { bot, section: "general", onSave: save }));
  await type(field(mounted.container, "Name"), "Scout");
  await submit(mounted.container);
  expect(alerts(mounted.container)).toEqual(["Bot is archived"]);
  expect(field(mounted.container, "Name").value).toBe("Scout");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith({ name: "Scout" });
});

test("creating a bot still sends every field", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save }));
  await type(field(mounted.container, "Name"), "Fresh");
  expect(button(mounted.container, "Create bot").disabled).toBe(true);
  await type(field<HTMLSelectElement>(mounted.container, "Provider"), "claude");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ name: "Fresh", description: "", instructions: "", modelId: null, runtime: { kind: "cli", provider: "claude" }, thinkingLevel: null, reasoningDisplay: "on", busyMessageMode: null, richUi: "auto", remoteFilesInPages: true });
});

test("creating a CLI bot submits the selected provider and model", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save }));
  await type(field(mounted.container, "Name"), "CLI bot");
  await click(field(mounted.container, "Provider CLI"));
  const provider = field<HTMLSelectElement>(mounted.container, "Provider");
  expect(provider.options).toHaveLength(19);
  await type(provider, "codex");
  expect(mounted.container.textContent).toContain("Model list unavailable.");
  await type(field(mounted.container, "Model"), "example-model");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    runtime: { kind: "cli", provider: "codex" },
    modelId: "example-model",
  }));
});

test("an unconfigured CLI bot can save its provider and model", async () => {
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot, section: "runtime", onSave: save }));
  const provider = field<HTMLSelectElement>(mounted.container, "Provider");
  expect(provider.value).toBe("");
  expect(mounted.container.textContent).toContain("Choose a provider to run this bot.");
  await type(provider, "openrouter");
  await type(field(mounted.container, "Model"), "provider/model");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ runtime: { kind: "cli", provider: "openrouter" }, modelId: "provider/model" });
});

test("the catalog keeps provider default first and limits efforts to the selected model", async () => {
  const save = vi.fn(async () => {});
  useProviderModels.mockImplementation((id) => id === "codex" ? {
    isPending: false, isError: false,
    data: { models: [
      { id: "recommended", name: "Recommended", isDefault: true, efforts: ["none", "low"] },
      { id: "large", name: "Large", efforts: ["medium", "xhigh"] },
      { id: "haiku", name: "Haiku", efforts: [] },
    ] },
  } : { isPending: false, isError: true });
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save }));
  await type(field(mounted.container, "Name"), "CLI bot");
  await type(field<HTMLSelectElement>(mounted.container, "Provider"), "codex");
  const model = field<HTMLSelectElement>(mounted.container, "Model");
  const effort = field<HTMLSelectElement>(mounted.container, "Effort");
  const options = (select: HTMLSelectElement) => [...select.options].map((option) => option.value);
  expect(model.options[0]?.text).toBe("Provider default");
  expect(options(model)).toEqual(["", "recommended", "large", "haiku"]);
  expect(options(effort)).toEqual(["", "none", "low"]);
  await type(effort, "low");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: null, thinkingLevel: "low" }));
  await type(model, "large");
  expect(options(effort)).toEqual(["", "medium", "xhigh"]);
  expect(effort.value).toBe("");
  await type(effort, "xhigh");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: "large", thinkingLevel: "xhigh" }));
  await type(model, "haiku");
  expect(effort.disabled).toBe(true);
  const note = mounted.container.querySelector(`[id="${effort.getAttribute("aria-describedby")}"]`);
  expect(note?.textContent).toBe("This model does not support effort settings.");
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: "haiku", thinkingLevel: null }));
  await type(field<HTMLSelectElement>(mounted.container, "Provider"), "claude");
  expect(field<HTMLInputElement>(mounted.container, "Model").value).toBe("");
});

test("editing reasoning display preserves a saved model and effort absent from the catalog", async () => {
  const save = vi.fn(async () => {});
  useProviderModels.mockReturnValue({
    isPending: false, isError: false, data: { models: [{ id: "new-model", name: "New", efforts: [] }] },
  });
  mounted = await mount(createElement(BotEditor, {
    bot: { ...bot, modelId: "old-model", runtime: { kind: "cli", provider: "codex" } }, section: "runtime", onSave: save,
  }));
  expect(field<HTMLSelectElement>(mounted.container, "Model").value).toBe("old-model");
  expect(button(mounted.container, "Save changes").disabled).toBe(true);
  await click(field(mounted.container, "Show reasoning"));
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith({ reasoningDisplay: "on" });
});

test("a new bot offers only ready providers, starts on the first one, and takes its text from the draft", async () => {
  useProviderSettings.mockReturnValue({ data: { providers: [{ id: "claude", status: "signed_out" }, { id: "codex", status: "ready" }, { id: "pi", status: "ready" }] } });
  const save = vi.fn(async () => {});
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: save, draft: { name: "Writer", description: "Drafts text", instructions: "Keep it short" } }));
  const provider = field<HTMLSelectElement>(mounted.container, "Provider");
  expect([...provider.options].filter((option) => !option.disabled).map((option) => option.value)).toEqual(["codex", "pi"]);
  expect(provider.value).toBe("codex");
  expect(field(mounted.container, "What should this bot help with?").value).toBe("Drafts text");
  await submit(mounted.container);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: "Writer", description: "Drafts text", instructions: "Keep it short", runtime: { kind: "cli", provider: "codex" } }));
});

test("a new bot with no ready provider shows Connect a provider instead of the picker", async () => {
  useProviderSettings.mockReturnValue({ data: { providers: [{ id: "claude", status: "signed_out" }, { id: "codex", status: "not_installed" }] } });
  const connect = vi.fn();
  mounted = await mount(createElement(BotEditor, { bot: null, onSave: vi.fn(async () => {}), onConnectProvider: connect }));
  expect(() => field(mounted!.container, "Provider")).toThrow();
  await click(button(mounted.container, "Connect a provider"));
  expect(connect).toHaveBeenCalledTimes(1);
  await type(field(mounted.container, "Name"), "Nobody");
  expect(button(mounted.container, "Create bot").disabled).toBe(true);
});

test("editing a bot asks for no provider status and keeps every provider", async () => {
  mounted = await mount(createElement(BotEditor, { bot, section: "runtime", onSave: vi.fn(async () => {}) }));
  expect(useProviderSettings).toHaveBeenCalledWith(false);
  expect(useWorkspaceProviders).toHaveBeenCalledWith(false);
  expect(field<HTMLSelectElement>(mounted.container, "Provider").options.length).toBeGreaterThan(3);
});

test("a member editing a bot can keep its unavailable provider or switch to one they can use", async () => {
  useWorkspaceProviders.mockReturnValue({ data: [
    { id: "claude", name: "Claude Code", access: "unavailable" },
    { id: "codex", name: "Codex", access: "owner_api_key" },
    { id: "pi", name: "Pi", access: "unavailable" },
  ] });
  const save = vi.fn(async () => {});
  const existing: BotRecord = { ...bot, runtime: { kind: "cli", provider: "claude" }, workspaceOwned: true };
  mounted = await mount(createElement(BotEditor, { bot: existing, member: true, section: "runtime", onSave: save }));
  const provider = field<HTMLSelectElement>(mounted.container, "Provider");
  expect(useWorkspaceProviders).toHaveBeenCalledWith(true);
  expect([...provider.options].map((option) => option.value)).toEqual(["", "claude", "codex"]);
  expect(provider.selectedOptions[0]?.textContent).toMatch(/unavailable/i);
  await click(field(mounted.container, "Show reasoning"));
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith({ reasoningDisplay: "on" });
  await type(provider, "codex");
  expect([...provider.options].find((option) => option.value === "claude")?.textContent).toMatch(/unavailable/i);
  await submit(mounted.container);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: { kind: "cli", provider: "codex" } }));
  expect([...provider.options].map((option) => option.value)).toEqual(["", "codex"]);
});

test.each(["owner_subscription", "owner_api_key", "shared", "own_sign_in"] as const)(
  "a member with %s access sees the appropriate model field and can still change effort",
  async (access) => {
    const grant = access === "owner_subscription" || access === "owner_api_key";
    useWorkspaceProviders.mockReturnValue({ data: [{
      id: "claude", name: "Claude Code", access,
      ...(grant ? { ownerUsage: { provider: "claude", mode: access, model: access === "owner_subscription" ? "host-model" : null,
        dailyRunLimit: null, concurrentRunLimit: null, dailyRuns: 0, activeRuns: 0, resetsAt: "2027-01-01T00:00:00Z" } } : {}),
    }] });
    useProviderModels.mockReturnValue({ isPending: false, isError: false, data: {
      models: [{ id: "host-model", name: "Host model", efforts: ["high", "low"], isDefault: true }],
    } });
    const save = vi.fn(async () => {});
    mounted = await mount(createElement(BotEditor, {
      bot: { ...bot, workspaceOwned: true, memberPrivate: true, runtime: { kind: "cli", provider: "claude" } },
      member: true, section: "runtime", onSave: save,
    }));
    const label = access === "owner_subscription" ? "Host model" : "Provider default";
    expect(mounted.container.textContent?.includes(`Model chosen by the host owner: ${label}`)).toBe(grant);
    expect(mounted.container.querySelector('[id$="-model"]') === null).toBe(grant);
    await type(field<HTMLSelectElement>(mounted.container, "Effort"), "low");
    await submit(mounted.container);
    expect(save).toHaveBeenCalledWith({ thinkingLevel: "low" });
  },
);
