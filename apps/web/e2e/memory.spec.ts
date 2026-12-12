import { expect, test, type Page } from "@playwright/test";
import {
  GREEN_MEMORY, NO_COLOUR_MEMORY_REPLY, RECALL_COLOUR_TURN, RECALL_GREEN_REPLY,
  REMEMBER_GREEN_REPLY, REMEMBER_GREEN_TURN,
} from "./environment.ts";
import { chat, expectReady, openSeededBot, sendMessage } from "./helpers.ts";

async function expectRememberedFact(page: Page) {
  const answer = page.getByText(REMEMBER_GREEN_REPLY, { exact: true });
  const message = chat(page).locator("[data-message-id]").filter({ has: answer });
  await expect(message.getByText(REMEMBER_GREEN_REPLY, { exact: true })).toBeVisible();
  const changes = message.locator("[data-memory-changes]");
  const summary = changes.getByText("Memory changed: 1 remembered", { exact: true });
  await expect(summary).toBeVisible();
  const fact = changes.getByRole("listitem").filter({ hasText: GREEN_MEMORY });
  await expect(fact).toBeHidden();
  await summary.click();
  await expect(fact).toBeVisible();
}

async function openMemorySettings(page: Page) {
  await chat(page).getByRole("button", { name: "Bot settings", exact: true }).click();
  await page.getByRole("region", { name: "Knows", exact: true }).getByRole("button", { name: /^Memory\b/ }).click();
  return page.getByRole("region", { name: "Memory", exact: true });
}

async function recallInNewChat(page: Page, botName: string, reply: string) {
  const tabs = chat(page).getByRole("navigation", { name: `Chats with ${botName}`, exact: true });
  await tabs.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page).toHaveURL(/\/c\/new\?bot=/);
  await expect(tabs.getByRole("button", { name: "Close New chat", exact: true })).toBeVisible();
  await sendMessage(page, RECALL_COLOUR_TURN);
  await expect(chat(page).getByText(reply, { exact: true })).toBeVisible();
  await expectReady(page);
}

test("remembers a fact across chats until the person deletes it in Memory settings", async ({ page }) => {
  const { name } = await openSeededBot(page);

  await test.step("Save a fact through chat and restore its memory change after reload", async () => {
    await sendMessage(page, REMEMBER_GREEN_TURN);
    await expectRememberedFact(page);
    await expectReady(page);
    await page.reload({ waitUntil: "commit" });
    await expectRememberedFact(page);
  });

  await test.step("Recall the saved fact in a different chat", () => recallInNewChat(page, name, RECALL_GREEN_REPLY));

  await test.step("Delete the bot's fact and verify that only the manual fact persists", async () => {
    const memory = await openMemorySettings(page);
    const rows = memory.getByRole("list", { name: "Memories", exact: true }).getByRole("listitem");
    const saved = rows.filter({ has: page.getByText(GREEN_MEMORY, { exact: true }) });
    await expect(saved.getByText("Essential · Saved by the bot", { exact: true })).toBeVisible();

    const manualFact = "The person prefers short replies.";
    await memory.getByRole("button", { name: "Add memory", exact: true }).click();
    const add = memory.getByRole("form", { name: "New memory", exact: true });
    await add.getByRole("textbox", { name: "Fact", exact: true }).fill(manualFact);
    await add.getByRole("button", { name: "Save memory", exact: true }).click();
    const manual = rows.filter({ has: page.getByText(manualFact, { exact: true }) });
    await expect(manual.getByText("Essential · Added by you", { exact: true })).toBeVisible();

    await saved.getByRole("button", { name: "Delete", exact: true }).click();
    await saved.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(saved).toHaveCount(0);
    await page.reload({ waitUntil: "commit" });
    await openMemorySettings(page);
    await expect(manual).toBeVisible();
    await expect(saved).toHaveCount(0);
  });

  await test.step("Verify a new chat no longer recalls the deleted fact", () => recallInNewChat(page, name, NO_COLOUR_MEMORY_REPLY));
});

test("edits and reclassifies a saved memory and persists the memory limit", async ({ page }) => {
  await openSeededBot(page);
  await sendMessage(page, REMEMBER_GREEN_TURN);
  await expectReady(page);
  const memory = await openMemorySettings(page);
  await expect(memory.getByRole("meter", { name: "Essential memory space", exact: true })).toBeVisible();
  const rows = memory.getByRole("list", { name: "Memories", exact: true }).getByRole("listitem");
  const saved = rows.filter({ has: page.getByText(GREEN_MEMORY, { exact: true }) });
  await expect(saved.getByText("Essential · Saved by the bot", { exact: true })).toBeVisible();
  await saved.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = memory.getByRole("form", { name: "Edit memory", exact: true });
  const editedFact = `${GREEN_MEMORY}, especially forest green.`;
  await edit.getByRole("textbox", { name: "Fact", exact: true }).fill(editedFact);
  await edit.getByRole("button", { name: "Save memory", exact: true }).click();

  const edited = rows.filter({ has: page.getByText(editedFact, { exact: true }) });
  await expect(edited.getByText("Essential · Saved by the bot, changed by you", { exact: true })).toBeVisible();
  await edited.getByRole("button", { name: "Make searchable", exact: true }).click();
  await expect(edited.getByText("Searchable · Saved by the bot, changed by you", { exact: true })).toBeVisible();
  await edited.getByRole("button", { name: "Make essential", exact: true }).click();
  await expect(edited.getByText("Essential · Saved by the bot, changed by you", { exact: true })).toBeVisible();

  const limit = "80";
  const limitInput = memory.getByRole("spinbutton", { name: "Most memories this bot keeps", exact: true });
  await limitInput.fill(limit);
  await memory.getByRole("button", { name: "Save limit", exact: true }).click();
  await expect(memory.getByText(`1 of ${limit} memories`, { exact: true })).toBeVisible();
  await page.reload({ waitUntil: "commit" });
  await openMemorySettings(page);
  await expect(limitInput).toHaveValue(limit);
  await expect(edited.getByText("Essential · Saved by the bot, changed by you", { exact: true })).toBeVisible();
});
