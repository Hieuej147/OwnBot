import { expect, test } from "@playwright/test";
import { chat, expectReady, seedBot, sendMessage } from "./helpers.ts";

test("a bot asks a teammate and the reply comes back to its chat with a link and a quote", async ({ page }) => {
  await page.goto("/");
  const [builder, lead] = await Promise.all([seedBot(page), seedBot(page)]);
  await page.goto(`/b/${lead.id}`);
  await expectReady(page);
  const conversation = chat(page);

  // The fake Claude CLI sends the request with send_message; the teammate answers on its own.
  await sendMessage(page, `ask teammate ${builder.id}`);
  await expect(conversation.getByText("I asked my teammate.", { exact: false })).toBeVisible();
  const reply = conversation.locator("[data-bot-message]").filter({ hasText: `Reply from ${builder.name}` });
  await expect(reply).toHaveCount(1, { timeout: 30_000 });
  await expect(reply.locator("blockquote")).toHaveText("Build the landing page");
  await expect(conversation.getByRole("region", { name: "Awaiting replies" })).toBeHidden();
  await expectReady(page);

  // A reload shows the reply once, from history.
  await page.reload();
  await expect(reply).toHaveCount(1);

  // The marker links to the teammate's chat, where the request shows who sent it.
  await reply.getByRole("link", { name: `Open ${builder.name}'s chat` }).click();
  await expect(chat(page).locator("[data-bot-message]").filter({ hasText: `From ${lead.name}` })).toHaveCount(1);
});
