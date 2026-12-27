import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, field, mountComponent, submit, type, type Mounted } from "./connectors/test-dom";
import FirstBotSetup from "./first-bot-setup";

vi.mock("./bot-template-gallery", async () => {
  const { createElement } = await import("react");
  return { default: ({ onBack }: { onBack: () => void }) => createElement("button", { onClick: onBack }, "From scratch") };
});

const { useProviderModels, useProviderSettings } = vi.hoisted(() => ({
  useProviderModels: vi.fn(() => ({ isPending: false, isError: true })),
  useProviderSettings: vi.fn(() => ({ data: { providers: [{ id: "claude", status: "ready" }, { id: "codex", status: "signed_out" }] } })),
}));
vi.mock("../../lib/providers/queries", () => ({
  useProviderModels, useProviderSettings,
  useWorkspaceProviders: () => ({ data: [
    { id: "codex", name: "Codex", access: "unavailable", personal: "signed_out" },
    { id: "claude", name: "Claude Code", access: "own_sign_in", personal: "ready" },
    { id: "pi", name: "Pi", access: "unavailable" },
  ] }),
}));
beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  // The avatar pauses its motion off screen; jsdom has no IntersectionObserver.
  globalThis.requestAnimationFrame ??= ((callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number);
  globalThis.cancelAnimationFrame ??= ((handle: number) => clearTimeout(handle));
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
});

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; });

test("blank creation still sends the welcome flag and chosen provider", async () => {
  const create = vi.fn(async () => {});
  mounted = await mountComponent(FirstBotSetup, { mode: "first", onCreate: create, onInstallTemplate: vi.fn() });
  expect(mounted.container.querySelector("h1")?.textContent).toBe("Create your first bot");
  await type(field(mounted.container, "Name"), "My bot");
  await submit(mounted.container);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    name: "My bot",
    runtime: { kind: "cli", provider: "claude" },
    avatar: expect.objectContaining({ seed: expect.stringMatching(/^[0-9a-f]{6}$/) }),
    welcome: true,
  }));
});

test("returning from the gallery preserves a blank bot draft", async () => {
  mounted = await mountComponent(FirstBotSetup, { mode: "additional", onCreate: vi.fn(), onInstallTemplate: vi.fn() });
  expect(mounted.container.querySelector("h1")).toBeNull();
  await type(field(mounted.container, "Name"), "Draft bot");
  await click(button(mounted.container, "Start from a template"));
  await click(button(mounted.container, "From scratch"));
  expect(field(mounted.container, "Name").value).toBe("Draft bot");
});

test("a member creates a private bot from the host's provider choices", async () => {
  const onCreate = vi.fn(async () => {});
  mounted = await mountComponent(FirstBotSetup, { mode: "first", member: true, onCreate, onInstallTemplate: vi.fn() });
  expect(() => button(mounted!.container, "Start from a template")).toThrow();
  const provider = field<HTMLSelectElement>(mounted.container, "Provider");
  expect([...provider.options].filter((option) => !option.disabled).map((option) => option.value)).toEqual(["claude"]);
  expect(provider.value).toBe("claude");
  expect(useProviderSettings).toHaveBeenCalledWith(false);
  await type(field(mounted.container, "Name"), "Private bot");
  await submit(mounted.container);
  expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: "Private bot", runtime: { kind: "cli", provider: "claude" } }));
});
