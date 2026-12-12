import { expect, test } from "@playwright/test";
import { VAULT_ORIGIN, VAULT_PATH, VAULT_PROMPT, VAULT_REPLY, VAULT_VALUE } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test("saves a key in a protected card and approves an authenticated API request after reloading", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  await sendMessage(page, VAULT_PROMPT);
  const card = chat(page).getByRole("region", { name: /^API key request from / });
  await expect(card.getByText(VAULT_ORIGIN, { exact: true })).toBeVisible();
  await page.reload();
  const field = card.getByLabel("API key", { exact: true });
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "off");
  await field.fill(VAULT_VALUE);
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card).toBeHidden();
  const approval = chat(page).locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", exact: true }) });
  await expect(approval.getByText(`GET ${VAULT_ORIGIN}${VAULT_PATH}`, { exact: false })).toBeVisible();
  await page.reload();
  await approval.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(chat(page).getByText(VAULT_REPLY, { exact: true })).toBeVisible();
  await expect(chat(page).getByText(VAULT_VALUE, { exact: false })).toHaveCount(0);
  await page.goto("/settings/vault");
  await expect(page.getByRole("heading", { name: "Vault" })).toBeVisible();
  await expect(page.getByRole("region", { name: "API keys" }).getByText(VAULT_ORIGIN, { exact: true })).toBeVisible();
  await expect(page.getByText(VAULT_VALUE, { exact: false })).toHaveCount(0);
});
