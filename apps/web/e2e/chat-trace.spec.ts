import { expect, test } from "@playwright/test";
import { TRACE_PROMPT, TRACE_REPLY } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test("shows a browser group and recovers from a throwing tool result renderer", async ({ page }) => {
  // The fake result's level-six Markdown heading is the sole render fault.
  await page.addInitScript(() => {
    const createElement = document.createElement.bind(document);
    document.createElement = (tagName: string, options?: ElementCreationOptions) => {
      if (tagName === "h6") throw new Error("Fixture tool renderer failure");
      return createElement(tagName, options);
    };
  });

  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  await sendMessage(page, TRACE_PROMPT);
  const conversation = chat(page);
  await expect(conversation.getByText(TRACE_REPLY, { exact: true })).toBeVisible();
  await expectReady(page);

  await conversation.locator("[data-turn-steps]").last().getByRole("button", { name: /^Thought for / }).first().click();
  const browser = conversation.locator("[data-browser-activity]");
  const summary = browser.locator("summary");
  await expect(summary).toHaveText(/Browsed 1 page\s*·\s*1 issue/);
  await summary.click();
  await expect(browser.getByRole("link", { name: "Sample page" })).toHaveAttribute("href", "https://example.test/");
  await expect(browser.getByText("The page closed.", { exact: true })).toBeVisible();
  const boundary = conversation.getByText("TraceFixture could not be drawn. The rest of this conversation is unaffected.");
  const fixture = conversation.getByRole("button", { name: "TraceFixture", exact: true });
  await expect(boundary.or(fixture)).toBeVisible();
  if (await fixture.isVisible()) await fixture.click();
  await expect(boundary).toBeVisible();
  await expect(conversation.getByText(TRACE_REPLY, { exact: true })).toBeVisible();
});
