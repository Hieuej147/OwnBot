import { afterEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type { ProviderSetting } from "@ownbot/contracts";
import { button, mount, settled, type, type Mounted } from "../../components/bots/connectors/test-dom";

const queries = vi.hoisted(() => ({
  isProviderSettingsForbidden: vi.fn(),
  useProviderCommand: vi.fn(),
  useProviderModels: vi.fn(),
  useProviderNativeTools: vi.fn(() => ({ isPending: false, isError: false, mutate: vi.fn() })),
  useProviderSettings: vi.fn(),
  useProviderUpdatePreference: vi.fn(),
}));
vi.mock("../../lib/providers/queries", () => queries);
const useMe = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/queries", () => ({ useMe }));
vi.mock("../../app/use-page-sidebar", () => ({ usePageSidebar: () => ({ openSidebar: undefined }) }));
const useUsage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/usage/queries", () => ({ useUsage }));

import ProvidersPage from "./providers";

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.clearAllMocks(); });

const opencode = (signedIn: boolean): ProviderSetting => ({
  id: "opencode", status: "ready", versions: ["2.2.5"], version: "2.2.5", acceptsKey: true,
  signInOptional: true, signedIn,
});
const ordinary: ProviderSetting = {
  id: "claude", status: "ready", versions: ["2.1.263"], version: "2.1.263", acceptsKey: true,
};

function page(hash = "") {
  return createElement(MemoryRouter, { initialEntries: [`/settings/providers${hash}`] }, createElement(ProvidersPage));
}

function setCatalog(providers: ProviderSetting[], checkForCliUpdates?: boolean) {
  queries.useProviderSettings.mockReturnValue({ data: { providers, checkForCliUpdates }, isPending: false, isError: false, isFetching: false, refetch: vi.fn() });
}

async function render(providers: ProviderSetting[], hash?: string) {
  useMe.mockReturnValue({ data: { role: "owner" } });
  setCatalog(providers);
  queries.useProviderCommand.mockReturnValue({ mutateAsync: vi.fn(), reset: vi.fn() });
  queries.useProviderModels.mockReturnValue({ data: { models: [{ id: "model", name: "Example model", isDefault: true }] } });
  const totals = { calls: 12, inputTokens: 900, outputTokens: 300, costUsd: 0.15, costUnknownCalls: 0, usageMissingCalls: 0 };
  useUsage.mockImplementation(({ to }, groupBy, provider) => ({
    data: { totals, groups: groupBy === "day"
      ? [{ ...totals, day: to }]
      : [{ ...totals, botId: "bot", botName: provider === "claude" ? "Claude bot" : "Research bot", botArchived: false }] },
  }));
  mounted = await mount(page(hash));
  return mounted.container;
}

test("OpenCode shows free-model and signed-in account actions without a free-model disconnect", async () => {
  const free = await render([opencode(false)], "#provider-opencode");
  expect(free.textContent).toContain("Free models available");
  expect(free.textContent).toContain("This CLI decides which actions to ask about; OwnBot cannot review the others.");
  expect(button(free, "Connect account").disabled).toBe(false);
  expect(button(free, "Use API key").disabled).toBe(false);
  expect([...free.querySelectorAll("button")].map((entry) => entry.textContent)).not.toContain("Disconnect");

  setCatalog([opencode(true)]);
  await mounted!.rerender(page("#provider-opencode"));
  const account = mounted!.container;
  expect(account.textContent).toContain("Signed in");
  expect(button(account, "Disconnect").disabled).toBe(false);
  expect(() => button(account, "Connect account")).toThrow("no button named Connect account");
});

test("a ready provider offers disconnect and shows the provider's reported default model", async () => {
  const container = await render([ordinary], "#provider-claude");
  expect(container.textContent).toContain("Ready");
  expect(button(container, "Disconnect").disabled).toBe(false);
  const models = container.querySelector('[aria-label="Claude Code models"]');
  expect(models?.textContent).toContain("Example model");
  expect(models?.textContent).toContain("Provider default");
  expect(container.textContent).toContain("Claude bot");
  expect(container.textContent).not.toContain("Research bot");
  expect(useUsage).toHaveBeenCalledWith(expect.anything(), "bot", "claude");
  expect(useUsage).toHaveBeenCalledWith(expect.anything(), "day", "claude");
});

test("the provider page shows the release, last successful check and failed probe step", async () => {
  const codex: ProviderSetting = {
    ...ordinary, id: "codex", version: "0.160.1", updateVersion: "0.161.0", previousVersion: "0.159.0",
    update: { checking: false, failed: true, checkedAt: Date.now() - 10 * 60_000,
      publishedAt: "2026-11-01T00:00:00.000Z", notesUrl: "https://github.com/openai/codex/releases/tag/rust-v0.161.0" },
    installTask: { stage: "isolation", failed: true },
  };
  await render([codex], "#provider-codex");
  setCatalog([codex], true);
  await mounted!.rerender(page("#provider-codex"));
  const container = mounted!.container;
  const send = vi.fn(async () => codex);
  queries.useProviderCommand.mockReturnValue({ mutateAsync: send, reset: vi.fn() });
  await mounted!.rerender(page("#provider-codex"));
  expect(container.textContent).toContain("v0.160.1");
  expect(container.textContent).toContain("Update available · v0.161.0");
  expect(container.querySelector("time")?.dateTime).toBe(codex.update?.publishedAt);
  expect(container.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe(codex.update?.notesUrl);
  expect(container.textContent).toContain("Last successful check 10 min ago");
  expect(container.textContent).toContain("Configuration isolation probe failed.");
  await settled(() => button(container, "Check for updates").click());
  await settled(() => button(container, "Skip this version").click());
  await settled(() => button(container, "Roll back to v0.159.0").click());
  expect(send.mock.calls).toEqual([[{ action: "check" }], [{ action: "skip", version: "0.161.0" }], [{ action: "rollback", version: "0.159.0" }]]);
});

test("the provider host setting can turn publisher checks off", async () => {
  await render([ordinary]);
  const mutate = vi.fn();
  queries.useProviderUpdatePreference.mockReturnValue({ mutate, isPending: false });
  setCatalog([ordinary], true);
  await mounted!.rerender(page());
  const toggle = mounted!.container.querySelector<HTMLInputElement>('[role="switch"][aria-label="Check for CLI updates"]')!;
  expect(toggle.checked).toBe(true);
  await settled(() => toggle.click());
  expect(mutate).toHaveBeenCalledWith(false);
});

test("runtime actions depend on the host role independently of the update preference", async () => {
  const codex: ProviderSetting = { ...ordinary, id: "codex", updateVersion: "9.9.9", previousVersion: "0.160.0" };
  const container = await render([codex], "#provider-codex");
  expect(button(container, "Update").disabled).toBe(false);
  expect(button(container, "Refresh models").disabled).toBe(false);

  useMe.mockReturnValue({ data: { role: "admin" } });
  await mounted!.rerender(page("#provider-codex"));
  expect(() => button(container, "Update")).toThrow("no button named Update");
  expect(() => button(container, "Refresh models")).toThrow("no button named Refresh models");
  expect(() => button(container, "Roll back to v0.160.0")).toThrow("no button named Roll back");
  expect(button(container, "Disconnect").disabled).toBe(false);
});

test("Providers shows recorded usage with totals, a bot breakdown and an adjustable range", async () => {
  const container = await render([ordinary], "#api-remote-agent-usage");
  const section = container.querySelector<HTMLElement>("#api-remote-agent-usage")!;
  expect(section.querySelector("h2")?.textContent).toBe("Usage report");
  expect(section.querySelector("[aria-label='Usage totals']")?.textContent).toContain("$0.15");
  expect(section.querySelector("table tbody")?.textContent).toContain("Research bot");
  expect(section.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("with 12 calls");
  expect(document.activeElement).toBe(section);
  const range = section.querySelector("select")!;
  expect(Array.from(range.options, (option) => option.value)).toEqual(["7", "30", "90"]);
  expect(range.value).toBe("30");
  await type(range, "7");
  const { from, to } = useUsage.mock.lastCall![0];
  expect((Date.parse(to) - Date.parse(from)) / 86_400_000).toBe(6);
});
