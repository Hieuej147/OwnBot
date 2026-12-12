import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { ChatQueueResponseSchema, PROVIDER_RUN_ERROR_MESSAGES, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { FAIL_WELCOME_DESCRIPTION, RELEASE_CHAT_QUEUE_TURN } from "./environment.ts";
import { chat, expectReady, sendMessage } from "./helpers.ts";

test("shows a failed Claude welcome run when resumed and after reload without an assistant bubble", async ({ page }) => {
  await page.goto("/groups");
  await page.getByRole("button", { name: "New bot or group" }).click();
  await page.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(`Failing welcome ${randomUUID().slice(0, 8)}`);
  await dialog.getByRole("textbox", { name: "What should this bot help with?", exact: true }).fill(FAIL_WELCOME_DESCRIPTION);
  await dialog.getByRole("combobox", { name: "Provider", exact: true }).selectOption("claude");

  const resumed = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.ok() && /^\/api\/threads\/[^/]+\/events$/.test(url.pathname) && url.searchParams.has("runId");
  });
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  const stream = new URL((await resumed).url());
  const threadPath = stream.pathname.replace(/\/events$/, "");
  const runId = stream.searchParams.get("runId");
  const messageId = randomUUID();
  const headers = { origin: stream.origin };
  const queued = await page.request.post(`${threadPath}/queue`, { headers, data: { messageId, text: RELEASE_CHAT_QUEUE_TURN } });
  expect(queued.status()).toBe(202);
  if (ChatQueueResponseSchema.parse(await queued.json()).status === "queued") {
    await expect.poll(async () => (await page.request.post(`${threadPath}/queue/${messageId}/steer`, { headers })).ok()).toBe(true);
  }

  const notice = chat(page).getByRole("alert").filter({ hasText: "Provider failed." });
  await expect(notice).toBeVisible();
  const history = ThreadHistoryResponseSchema.parse(await (await page.request.get(`${threadPath}/messages`)).json());
  expect(history.lastRunError).toEqual({ runId, message: PROVIDER_RUN_ERROR_MESSAGES.other });
  expect(history.messages.filter((message) => message.role === "assistant")).toEqual([]);

  await page.reload();
  await expect(notice).toBeVisible();
  await expectReady(page);
  await notice.getByRole("button", { name: "Dismiss error" }).click();
  await expect(notice).toBeHidden();
  await sendMessage(page, "Try again");
  const reply = chat(page).getByText(/Try again\.$/);
  await expect(reply).toBeVisible();
  await expectReady(page);
  await page.reload();
  await expect(reply).toBeVisible();
  await expect(notice).toBeHidden();
});
