import { expect, test } from "@playwright/test";
import { chat, expectReady, openSeededBot, sendMessage } from "./helpers.ts";

test("clears the private transcript live and opens earlier messages from a search result", async ({ page, context }) => {
  await openSeededBot(page);
  const threadUrl = page.url();
  await sendMessage(page, "Archaeology notes for the archive");
  const conversation = chat(page);
  const earlierText = "You said user: Archaeology notes for the archive.";
  await expect(conversation.getByText(earlierText, { exact: true })).toBeVisible();
  await expectReady(page);

  const otherTab = await context.newPage();
  await otherTab.goto(threadUrl, { waitUntil: "commit" });
  await expect(chat(otherTab).getByText(earlierText, { exact: true })).toBeVisible();

  await conversation.getByRole("button", { name: "Clear context", exact: true }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Clear context?" });
  await expect(confirmation.getByText(/Earlier messages will be hidden/)).toBeVisible();
  await confirmation.getByRole("button", { name: "Clear context", exact: true }).click();

  const divider = conversation.getByRole("group", { name: "Context cleared", exact: true });
  await expect(divider).toHaveCount(1);
  await expect(divider.locator("time")).toHaveAttribute("datetime", /T/);
  await expect(conversation.getByText(earlierText, { exact: true })).toHaveCount(0);
  await expect(chat(otherTab).getByRole("group", { name: "Context cleared", exact: true })).toHaveCount(1);
  await expect(chat(otherTab).getByText(earlierText, { exact: true })).toHaveCount(0);

  await divider.getByRole("button", { name: "Show earlier messages" }).click();
  await expect(conversation.getByText(earlierText, { exact: true })).toBeVisible();
  await expect(chat(otherTab).getByText(earlierText, { exact: true })).toHaveCount(0);
  await otherTab.close();
  await divider.getByRole("button", { name: "Hide earlier messages" }).click();
  await expect(conversation.getByText(earlierText, { exact: true })).toHaveCount(0);

  await sendMessage(page, "A fresh conversation");
  await expect(conversation.getByText("You said user: A fresh conversation.", { exact: true })).toBeVisible();
  await expectReady(page);
  await page.reload({ waitUntil: "commit" });
  await expect(divider).toHaveCount(1);
  await expect(conversation.getByText("You said user: A fresh conversation.", { exact: true })).toBeVisible();
  await expect(conversation.getByText(earlierText, { exact: true })).toHaveCount(0);

  await page.getByRole("searchbox", { name: "Search messages" }).fill("Archaeology");
  await page.getByRole("list", { name: "Search results" }).getByRole("button").first().click();
  await expect(page).toHaveURL(/\?message=/);
  await expect(conversation.getByText(earlierText, { exact: true })).toBeVisible();
  await page.reload({ waitUntil: "commit" });
  await expect(divider.getByRole("button", { name: "Hide earlier messages" })).toBeVisible();
  await expect(conversation.getByText(earlierText, { exact: true })).toBeVisible();
});
