import { expect, test, type Page } from "@playwright/test";
import { HOLD_CHAT_QUEUE_TURN, RELEASE_CHAT_QUEUE_TURN } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

async function sendWhileBusy(page: Page, text: string) {
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(text);
  await composer.press("Enter");
}

test("a busy message steers into Claude and stays in the transcript after reload", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  const conversation = chat(page);
  await sendMessage(page, HOLD_CHAT_QUEUE_TURN);
  await expect(conversation.getByText("Waiting for a steered message.", { exact: false })).toBeVisible();

  const text = "Use the new config";
  await sendWhileBusy(page, text);
  await expect(conversation.locator("[data-live-steered]").getByText(text, { exact: true })).toBeVisible();
  await expect(conversation.getByRole("button", { name: "Stop generating" })).toBeVisible();

  await sendWhileBusy(page, RELEASE_CHAT_QUEUE_TURN);
  await expectReady(page);
  await page.reload();
  await expect(conversation.getByText(text, { exact: true })).toHaveCount(1);
  await expect(conversation.locator("[data-live-steered]")).toHaveCount(0);
});

test("queue mode survives reload and streams the follow-up turn started by the worker", async ({ page }) => {
  await page.goto("/");
  const bot = await createBot(page);
  await expectReady(page);
  const api = await bot.sidebarLink.getAttribute("href");
  const botId = api?.match(/^\/b\/([^/]+)$/)?.[1];
  expect(botId).toBeTruthy();
  expect((await page.request.patch(`/api/bots/${botId}`, {
    headers: { origin: new URL(page.url()).origin },
    data: { busyMessageMode: "queue" },
  })).ok()).toBe(true);
  await page.reload();
  await expectReady(page);

  const conversation = chat(page);
  const queue = conversation.getByRole("region", { name: "Queued messages" });
  await sendMessage(page, HOLD_CHAT_QUEUE_TURN);
  await expect(conversation.getByText("Waiting for a steered message.", { exact: false })).toBeVisible();
  const followUp = `Follow-up: ${HOLD_CHAT_QUEUE_TURN}`;
  await sendWhileBusy(page, followUp);
  await expect(queue.getByText(followUp, { exact: true })).toBeVisible();

  await page.reload();
  await expect(queue.getByText(followUp, { exact: true })).toBeVisible();
  await sendWhileBusy(page, RELEASE_CHAT_QUEUE_TURN);
  const release = queue.getByRole("listitem").filter({ hasText: RELEASE_CHAT_QUEUE_TURN });
  await release.getByRole("button", { name: "Steer", exact: true }).click();
  await expect(queue.getByText(followUp, { exact: true })).toBeHidden();
  await expect(conversation.getByText(`You said ${followUp}.`, { exact: false })).toBeVisible({ timeout: 20_000 });
  await expect(conversation.getByRole("button", { name: "Stop generating" })).toBeVisible();
  await expectReadyAfterRelease(page);
});

async function expectReadyAfterRelease(page: Page) {
  await sendWhileBusy(page, RELEASE_CHAT_QUEUE_TURN);
  const release = chat(page).getByRole("region", { name: "Queued messages" }).getByRole("listitem").filter({ hasText: RELEASE_CHAT_QUEUE_TURN });
  await release.getByRole("button", { name: "Steer", exact: true }).click();
  await expectReady(page);
}
