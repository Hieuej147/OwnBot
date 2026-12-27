import { expect, test } from "@playwright/test";
import { TASK_DELEGATE_PROMPT, TASK_DELEGATE_TITLE, TASK_REVIEW_BRIEF, TASK_REVIEW_RESULT } from "./environment.ts";
import { chat, openSeededBot, sendMessage } from "./helpers.ts";

test("starts a task from the composer, reviews a plain reply, and resolves it", async ({ page }) => {
  await openSeededBot(page);
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByRole("textbox", { name: "What should the bot do?" }).fill(TASK_REVIEW_BRIEF);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("Ready for review", { exact: true })).toBeVisible();
  // The sidebar can preview the same reply from an earlier run of this bot.
  await expect(page.getByRole("main").getByText(TASK_REVIEW_RESULT, { exact: true })).toBeVisible();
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
  await page.getByRole("button", { name: "Send options" }).click();
  await page.getByRole("menuitem", { name: "Save for later" }).click();
  const saved = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: TASK_REVIEW_BRIEF, exact: true }) });
  await expect(saved.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await saved.getByRole("button", { name: "Start", exact: true }).click();
  // The page follows the started task to Active, where its row keeps the same title.
  await expect(page.getByRole("button", { name: "Active", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(saved.filter({ hasText: TASK_REVIEW_RESULT })).toBeVisible();
  await page.getByRole("button", { name: "Up next", exact: true }).click();
  await expect(page.getByText("Save a task for later to see it here.", { exact: true })).toBeVisible();
  await expect(saved).toHaveCount(0);
});

test("delegates in chat, then opens and resolves the task from the report", async ({ page }) => {
  await openSeededBot(page);
  await sendMessage(page, TASK_DELEGATE_PROMPT);
  const origin = chat(page);
  await expect(origin.getByRole("region", { name: "Task", exact: true }).getByRole("link", { name: TASK_DELEGATE_TITLE })).toBeVisible();
  const report = origin.getByRole("region", { name: "Task report" });
  await expect(report).toContainText(TASK_REVIEW_RESULT);
  await expect(report).toContainText("Ready for review");
  await page.reload();
  await expect(origin.getByRole("region", { name: "Task", exact: true }).getByRole("link", { name: TASK_DELEGATE_TITLE })).toBeVisible();
  await report.getByRole("link", { name: "Open task" }).click();
  await expect(page.getByRole("heading", { name: TASK_DELEGATE_TITLE })).toBeVisible();
  await page.getByRole("button", { name: "Mark as done" }).click();
  await expect(page.getByText("Resolved", { exact: true })).toBeVisible();
});
