import { expect, test } from "@playwright/test";
import { TASK_REVIEW_BRIEF, TASK_REVIEW_RESULT } from "./environment.ts";
import { openSeededBot } from "./helpers.ts";

test("creates a task, reviews the bot's proposal, and marks it done", async ({ page }) => {
  const bot = await openSeededBot(page);
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Review sample packet");
  await page.getByLabel("Brief", { exact: true }).fill(TASK_REVIEW_BRIEF);
  await page.getByLabel("Bot", { exact: true }).selectOption(bot.id);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review sample packet" })).toBeVisible();
  const details = page.getByRole("complementary", { name: "Task details" });
  await expect(details.getByText("Ready for review", { exact: true })).toBeVisible();
  await expect(details.getByText(TASK_REVIEW_RESULT, { exact: false })).toBeVisible();
  await details.getByRole("button", { name: "Mark as done" }).click();
  await expect(details.getByText("Done", { exact: true })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("link", { name: /Review sample packet/ })).toBeVisible();
});
