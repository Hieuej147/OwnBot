import { expect, test } from "@playwright/test";
import { TASK_REVIEW_BRIEF, TASK_REVIEW_RESULT } from "./environment.ts";
import { openSeededBot } from "./helpers.ts";

test("starts a task from the composer, reviews a plain reply, and resolves it", async ({ page }) => {
  await openSeededBot(page);
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByRole("textbox", { name: "What should the bot do?" }).fill(TASK_REVIEW_BRIEF);
  await page.getByRole("button", { name: "Start now" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("Ready for review", { exact: true })).toBeVisible();
  await expect(page.getByText(TASK_REVIEW_RESULT, { exact: true })).toBeVisible();
  const title = await page.getByRole("heading", { level: 1 }).innerText();
  await page.getByRole("button", { name: "Mark as done" }).click();
  await expect(page.getByText("Resolved", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to Tasks" }).click();
  await page.getByRole("button", { name: "Resolved", exact: true }).click();
  await expect(page.getByRole("link", { name: title, exact: true })).toBeVisible();
});

test("saves a task in Up next and starts it from its row", async ({ page }) => {
  await openSeededBot(page);
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByRole("textbox", { name: "What should the bot do?" }).fill(TASK_REVIEW_BRIEF);
  await page.getByRole("button", { name: "Save for later" }).click();
  const saved = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: TASK_REVIEW_BRIEF, exact: true }) });
  await expect(saved.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await saved.getByRole("button", { name: "Start", exact: true }).click();
  await expect(saved).toHaveCount(0);
  await page.getByRole("button", { name: "Active", exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: TASK_REVIEW_RESULT })).toBeVisible();
});
