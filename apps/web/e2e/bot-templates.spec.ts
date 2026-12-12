import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { chat } from "./helpers.ts";

async function openNewBot(page: Page) {
  await page.getByRole("button", { name: "New bot or group" }).click();
  await page.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await dialog.getByRole("button", { name: "Start from a template", exact: true }).click();
  return dialog;
}

test("finds a catalog template by search, category and skill source and creates a bot", async ({ page }) => {
  await page.route("**/api/provider-settings", (route) => route.fulfill({ json: { providers: [
    { id: "claude", status: "ready", version: null, versions: [], acceptsKey: false },
    { id: "codex", status: "ready", version: null, versions: [], acceptsKey: false },
    { id: "pi", status: "signed_out", version: null, versions: [], acceptsKey: false },
  ] } }));
  await page.route("**/api/provider-settings/claude/models", (route) => route.fulfill({ json: { models: [
    { id: "sonnet", name: "Sonnet", isDefault: true, efforts: ["low", "high"] },
    { id: "haiku", name: "Haiku", efforts: [] },
  ] } }));
  await page.route("**/api/provider-settings/codex/models", (route) => route.fulfill({ json: { models: [
    { id: "codex-default", name: "Codex default", isDefault: true, efforts: [] },
    { id: "codex-test", name: "Codex test", efforts: [] },
  ] } }));
  await page.goto("/");
  const dialog = await openNewBot(page);
  const category = dialog.getByRole("combobox", { name: "Category", exact: true });
  const source = dialog.getByRole("combobox", { name: "Skill source", exact: true });
  await expect(category).toBeVisible();
  await expect(source).toBeVisible();
  await category.selectOption("operations");
  await source.selectOption("pstack");
  const search = dialog.getByRole("searchbox", { name: "Search templates" });
  await search.fill("campaign");
  await expect(dialog.getByText("No templates match your filters.")).toBeVisible();
  await search.fill("POTETO MODE");
  await dialog.getByRole("button", { name: "OwnBot Setup Guide", exact: true }).click();
  const preview = dialog.getByRole("region", { name: "Template preview" });
  const skill = preview.getByRole("listitem").filter({ has: page.getByText("pstack-poteto-mode", { exact: true }) });
  await expect(skill.getByText("May not fit OwnBot.", { exact: true })).toBeVisible();
  await expect(preview.getByText("Routines (installed disabled)")).toBeVisible();
  const model = preview.getByRole("combobox", { name: "Model", exact: true });
  await model.selectOption("haiku");
  await expect(model).toHaveValue("haiku");
  const provider = preview.getByRole("combobox", { name: "Provider", exact: true });
  await expect(provider).toHaveValue("claude");
  await expect(provider.locator("option")).toHaveCount(2);
  await provider.selectOption("codex");
  await expect(model).toHaveValue("");
  await model.selectOption("codex-test");
  const installed = page.waitForResponse((response) => response.url().endsWith("/api/bot-templates/install"));
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  expect(await (await installed).json()).toMatchObject({ bot: { runtime: { provider: "codex" }, modelId: "codex-test" } });
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Bots", exact: true }).getByRole("link", { name: /OwnBot Setup Guide/ })).toHaveAttribute("aria-current", "page");
});

test("downloads a bot template and installs another bot from its file preview", async ({ page }) => {
  await page.goto("/");
  const create = await openNewBot(page);
  await create.getByRole("button", { name: "Research Assistant", exact: true }).click();
  await create.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(create).toBeHidden();
  const roster = page.getByRole("navigation", { name: "Bots", exact: true });
  const researchBots = roster.getByRole("link", { name: /Research Assistant/ });
  await expect(researchBots).toHaveAttribute("aria-current", "page");
  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  await page.getByRole("region", { name: "Profile", exact: true }).getByRole("button", { name: /^General\b/ }).click();
  await page.getByRole("button", { name: "Export as template", exact: true }).click();
  await expect(page.getByText(/Included.*enabled skill revisions/)).toBeVisible();
  await expect(page.getByText(/Excluded.*Memories, chats/)).toBeVisible();
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download JSON", exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("ownbot-template.json");

  await page.goto("/bots");
  const importDialog = await openNewBot(page);
  await importDialog.getByLabel("Template file", { exact: true }).setInputFiles({
    name: download.suggestedFilename(), mimeType: "application/json", buffer: await readFile(await download.path()),
  });
  const preview = importDialog.getByRole("region", { name: "Template preview", exact: true });
  await expect(preview.getByRole("heading", { name: "Research Assistant" })).toBeVisible();
  await expect(preview.getByText("Researcher", { exact: true })).toBeVisible();
  await expect(preview.getByText("compare-sources", { exact: true })).toBeVisible();
  await expect(preview.getByRole("combobox", { name: "Provider", exact: true })).toHaveValue("claude");
  await importDialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(importDialog).toBeHidden();
  await expect(researchBots).toHaveCount(2);
  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  await page.getByRole("region", { name: "Knows", exact: true }).getByRole("button", { name: /^Skills\b/ }).click();
  const restored = page.getByRole("region", { name: "Skills", exact: true }).getByRole("listitem").filter({ hasText: "compare-sources" });
  await expect(restored.getByText("Pinned at r1")).toBeVisible();
  await expect(restored.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
});
