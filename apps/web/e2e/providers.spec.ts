import { expect, test } from "@playwright/test";
import { inspectProviderRelease } from "../../supervisor/src/provider-lock.ts";
import { createProviderRuntimeCatalog } from "../../supervisor/src/provider-runtime-catalog.ts";
import { createProviderService, type ProviderStorage } from "../../supervisor/src/providers.ts";
import { createSupervisorApp } from "../../supervisor/src/server.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test("the shell shows provider usage and chat can install a pinned update", async ({ page }) => {
  const pin = inspectProviderRelease("codex")!;
  const claude = inspectProviderRelease("claude")!;
  const previous = { ...pin, version: "1.0.0" };
  const next = { ...pin, version: "1.1.0" };
  const installed = new Set([previous.version, claude.version]);
  let modelName = "Fake Codex model";
  let finishInstall!: () => void;
  const allowInstall = new Promise<void>((resolve) => { finishInstall = resolve; });
  const storage: ProviderStorage = {
    installed: async ({ version }) => installed.has(version),
    ready: async () => true,
    install: async ({ version }) => {
      await allowInstall;
      installed.add(version);
    },
    connect: async () => { throw new Error("Unexpected connect"); },
    models: async () => ({ models: [{ id: "fake-codex-model", name: modelName, efforts: [], isDefault: true }] }),
    disconnect: async () => {},
    setKey: async () => {},
  };
  const providers = createProviderService(storage, createProviderRuntimeCatalog(storage.installed, [previous, next, claude]));
  const observedAt = Date.now();
  const resetsAt = Math.floor(observedAt / 1000) + 3600;
  providers.recordUsage("codex", { sessionStartedAt: observedAt - 1000, windows: [
    { kind: "primary", usedPercent: 91, durationMinutes: 300, observedAt, resetsAt },
    { kind: "secondary", usedPercent: 22, durationMinutes: 10080, observedAt },
  ] });
  const token = "p".repeat(40);
  const fakeComputer = async (): Promise<never> => { throw new Error("Unexpected computer action"); };
  const supervisor = createSupervisorApp({
    providers, token, healthy: async () => true,
    computers: { ensure: fakeComputer, stop: fakeComputer, list: async () => [], listTeams: async () => [] },
  });
  await page.route(/\/api\/provider-settings(?:\/|$)/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/provider-settings", "/providers");
    const response = await supervisor.request(path, {
      method: request.method(),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: request.postData(),
    });
    await route.fulfill({ status: response.status, json: await response.json() });
  });

  await page.goto("/");
  const rail = page.getByRole("navigation", { name: "Provider usage" });
  const codexIcon = rail.getByRole("link", { name: /Codex, Session.*9% left, Weekly 78% left/ });
  await expect(codexIcon.locator('[data-usage-window="primary"]')).toHaveCSS("background-image", /conic-gradient.*9%/);
  await expect(codexIcon.locator('[data-usage-window="secondary"]')).toHaveCSS("background-image", /conic-gradient.*78%/);
  await expect(rail.getByRole("link", { name: /Claude Code/ })).toHaveCount(0);
  await codexIcon.hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip.getByRole("meter", { name: "Session (5 hours)" })).toHaveAttribute("aria-valuetext", "9% left");
  await expect(tooltip.locator("time")).toHaveAttribute("datetime", new Date(resetsAt * 1000).toISOString());
  await expect(tooltip.getByRole("meter", { name: "Weekly" })).toHaveAttribute("aria-valuetext", "78% left");
  await codexIcon.press("Enter");
  await expect(page).toHaveURL(/\/settings\/providers#provider-codex$/);

  await expect(page.getByRole("heading", { name: "Providers", exact: true })).toBeVisible();
  const row = page.locator("#provider-codex");
  await expect(row.getByText(`v${previous.version}`, { exact: true })).toBeVisible();
  await expect(row.getByRole("meter", { name: "Session (5 hours)" })).toHaveAttribute("aria-valuenow", "9");
  await expect(row.getByRole("button", { name: "Disconnect" })).toBeVisible();
  const models = row.getByRole("list", { name: "Codex models" });
  await expect(models).toContainText("Fake Codex model");
  await expect(models).toContainText("Provider default");
  await expect(row.getByText(`Update available · v${next.version}`)).toBeVisible();

  modelName = "Refreshed Codex model";
  const command = page.waitForRequest((request) => request.method() === "POST"
    && new URL(request.url()).pathname === "/api/provider-settings/codex");
  await row.getByRole("button", { name: "Refresh models" }).click();
  expect((await command).postDataJSON()).toEqual({ action: "refresh_models" });
  await expect(models).toContainText("Refreshed Codex model");

  await page.goBack();
  await createBot(page, "codex");
  const chatUrl = page.url();
  const toasts = page.getByRole("region", { name: "Notifications" });
  const notice = toasts.getByText("Codex update available");
  await expect(notice).toBeVisible();
  await expect(toasts.getByText(`v${previous.version} → v${next.version}`)).toBeVisible();
  // The toast floats below the header: the chat keeps its height and the message box stays free.
  const toastBox = (await toasts.getByRole("dialog").boundingBox())!;
  const messageBox = (await chat(page).getByRole("textbox", { name: "Message", exact: true }).boundingBox())!;
  expect(toastBox.y + toastBox.height).toBeLessThan(messageBox.y);
  await toasts.getByRole("button", { name: "Update", exact: true }).click();
  const exchange = "Keep this earlier exchange";
  const draft = chat(page).getByRole("textbox", { name: "Message", exact: true });
  try {
    await expect(toasts.getByText(`Updating Codex to v${next.version}…`)).toBeVisible();
    await sendMessage(page, exchange);
    await expect(chat(page).getByText(`You said ${exchange}.`, { exact: true })).toBeVisible();
    await expectReady(page);
    await draft.fill("Keep this draft during the update");
  } finally {
    finishInstall();
  }
  await expect(toasts.getByText(`Codex updated to v${next.version}.`)).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(toasts.getByRole("button", { name: "Update", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(chatUrl);
  await expect(draft).toHaveValue("Keep this draft during the update");
  expect(installed).toEqual(new Set([previous.version, next.version, claude.version]));

  await codexIcon.click();
  await expect(row.getByText(`v${next.version}`, { exact: true })).toBeVisible();
});

test("legacy Usage links open the report at the bottom of Providers", async ({ page }) => {
  await page.goto("/settings/usage");
  await expect(page).toHaveURL(/\/settings\/providers#api-remote-agent-usage$/);
  const report = page.getByRole("region", { name: "Usage report" });
  await expect(report).toBeInViewport();
  await expect(report.getByRole("combobox", { name: "Usage date range" })).toHaveValue("30");
});
