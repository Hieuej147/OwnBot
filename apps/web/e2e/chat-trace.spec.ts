import { expect, test } from "@playwright/test";
import { APPROVAL_PROMPT, TRACE_PROMPT, TRACE_REPLY } from "./environment.ts";
import { chat, createBot, expectReady, sendMessage } from "./helpers.ts";

test("shows Thinking before output, then inline icon lines with collapsed results", async ({ page }) => {
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/agents/*/runs", async (route) => {
    await wait;
    await route.continue();
  }, { times: 1 });

  const conversation = chat(page);
  const status = conversation.locator("[data-run-status]");
  try {
    await sendMessage(page, TRACE_PROMPT);
    await expect(status.getByRole("status")).toHaveText("Thinking");
    await expect(status.locator("[data-run-elapsed]")).toHaveText(/^· \d+s$/);
  } finally { release(); }
  await Promise.all([
    expect(conversation.getByText(TRACE_REPLY, { exact: true })).toBeVisible(),
    expect(status.getByRole("status")).toHaveText("Done"),
    expect(status.locator('[data-motion="done"]')).toBeVisible(),
  ]);
  await expectReady(page);
  await expect(status).toHaveCount(0);

  const command = conversation.locator("details").filter({ has: page.locator("summary > span [data-tool-icon=terminal]") })
    .filter({ hasText: "Ran a command" });
  const read = conversation.locator("details").filter({ has: page.locator("summary > span [data-tool-icon=file]") })
    .filter({ hasText: "Read a file" });
  await expect(command).toHaveCount(1);
  await expect(read).toHaveCount(1);
  await expect(command.locator("summary")).toHaveText(/Ran a command\s*pwd/);
  await expect(read.locator("summary")).toHaveText(/Read a file\s*\/workspace\/sample\.md/);
  const output = command.getByText("Sample command output", { exact: true });
  await expect(output).toBeHidden();
  await expect(command.getByRole("button", { name: "Copy result" })).toBeHidden();
  await command.locator("summary").click();
  await expect(output).toBeVisible();
  await expect(command.getByRole("button", { name: "Copy result" })).toBeVisible();

  const browser = conversation.locator("[data-browser-activity]");
  await expect(browser).toHaveCount(1);
  await expect(browser.locator("summary").first()).toHaveText(/Browsed 1 page\s*·\s*1 issue/);
  await expect(browser.locator("summary").first().locator("[data-tool-icon=world]")).toBeVisible();
  await expect(browser.getByRole("link", { name: "Sample page" })).toBeHidden();
  await browser.locator("summary").first().click();
  await expect(browser.getByRole("link", { name: "Sample page" })).toHaveAttribute("href", "https://example.test/");
  await expect(browser.getByText("Opened a page", { exact: true })).toBeVisible();
  await expect(browser.getByText("Inspected a page, didn't work", { exact: true })).toBeVisible();

  await sendMessage(page, APPROVAL_PROMPT);
  const card = conversation.locator("section").filter({ has: page.getByRole("heading", { name: "Needs you", exact: true }) });
  await expect(card.getByText("run_command", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(conversation.getByText("Ran it.", { exact: true })).toBeVisible();
});

test("shows the connected app logo on its tool line", async ({ page }) => {
  const logo = "/fixtures/trace-app.svg";
  await page.route("**/api/config", (route) => route.fulfill({ json: { enabled: true } }));
  await page.route("**/api/connections/catalog?botId=*", (route) => route.fulfill({ json: {
    apps: [{ connectorId: "composio", app: "gmail", logo }],
  } }));
  await page.route(`**${logo}`, (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="blue"/></svg>',
  }));
  await page.goto("/");
  await createBot(page);
  await expectReady(page);
  await sendMessage(page, TRACE_PROMPT);
  const conversation = chat(page);
  await expect(conversation.getByText(TRACE_REPLY, { exact: true })).toBeVisible();
  const line = conversation.locator("summary").filter({ hasText: "Send message" });
  const image = line.locator("img");
  await expect(image).toHaveAttribute("src", logo);
  await image.scrollIntoViewIfNeeded();
  await expect(image).toHaveJSProperty("naturalWidth", 16);
  await expect(line.locator('[data-tool-icon="plug"]')).toHaveCount(0);
});

test("a throwing tool result renderer leaves the rest of the transcript visible", async ({ page }) => {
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
  await expect(conversation.getByText("TraceFixture could not be drawn. The rest of this conversation is unaffected.")).toBeVisible();
});
