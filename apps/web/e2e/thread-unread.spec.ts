import { expect, test, type Page } from "@playwright/test";
import { ThreadReadStateBodySchema, ThreadResponseSchema } from "@ownbot/contracts";
import { chat, expectReady, openSeededBot, sendMessage } from "./helpers.ts";

function visibility(page: Page, state: DocumentVisibilityState) {
  return page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("marks only displayed replies read and keeps a manually unread chat unread until reopen", async ({ page }) => {
  const { sidebarLink } = await openSeededBot(page);
  await page.bringToFront();
  await expectReady(page);
  const path = new URL(page.url()).pathname;
  const id = path.split("/").at(-1)!;
  const requests: number[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith(`/api/threads/${id}/read-state`)) return;
    const body = ThreadReadStateBodySchema.parse(request.postDataJSON());
    if (body.action === "read") requests.push(body.seq);
  });
  const serverUnread = async () => {
    const response = await page.request.get(`/api/threads/${id}`);
    return ThreadResponseSchema.parse(await response.json()).thread.unread;
  };

  await sendMessage(page, "Read this reply");
  await expect(chat(page).getByText(/You said .*Read this reply\./)).toBeVisible();
  await expect.poll(() => requests.length).toBe(1);
  await expect.poll(serverUnread).toBe(false);
  await expectReady(page);

  await visibility(page, "hidden");
  await sendMessage(page, "Keep this reply unread");
  await expect(chat(page).getByText(/You said .*Keep this reply unread\./)).toBeVisible();
  await expect.poll(serverUnread).toBe(true);
  await expect(sidebarLink).toContainText("1 unread chat");
  expect(requests).toHaveLength(1);

  await visibility(page, "visible");
  await expect.poll(serverUnread).toBe(false);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBeGreaterThan(requests[0]!);

  await chat(page).getByRole("button", { name: "Chat options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
  await expect(sidebarLink).toContainText("1 unread chat");
  await expect(page.getByRole("link", { name: "Unread Main", exact: true })).toBeVisible();
  await visibility(page, "hidden");
  await visibility(page, "visible");
  await expect.poll(serverUnread).toBe(true);
  expect(requests).toHaveLength(2);

  await page.reload();
  await expect(chat(page).getByText(/You said .*Keep this reply unread\./)).toBeVisible();
  await expect.poll(serverUnread).toBe(false);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toBeGreaterThan(requests[1]!);
  await expect(sidebarLink).not.toContainText("unread chat");
});
